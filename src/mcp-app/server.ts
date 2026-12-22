// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  computeThreeWayDiffStats,
  formatSignedDelta,
  isValidGitRef,
  type ThreeWayDiffStats,
} from '../shared/geometryDiff.ts';
import {
  STANDALONE_MAX_ITERATIONS,
  generateFallbackIterationDescription,
  isDiffableIteration,
  normalizeIterationDescription,
  selectStandaloneTimelineEntries,
} from '../shared/iterationHistory.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import {
  extractDependencies,
  formatOpenScadValue,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  DiffComputationMode,
  IterationSummary,
  LogEntry,
  RenderBackend,
  StandaloneTimelineEntry,
  ThreeWayDiffPayload,
  TimelineMetadata,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import {
  IterationStore,
  VALID_MODEL_KEY_RE,
  computeModelKey,
  isValidIterationId,
  isValidModelKey,
} from './iterationStore.ts';
import { saveSnapshotPng } from './snapshotStore.ts';
import {
  WasmWorkerPool,
  computeDepsSha256,
  computeThreeWay3mfMeshDiff,
  computeThreeWayMeshDiff,
  computeTwoWaySvgDiff,
  ensureValidProcessCwd,
  resolveWorkerScriptPath,
  type CustomizerOverrideValue,
  type WasmRenderResponse,
} from './wasmEngine.ts';
import {
  detectNodeRuntimeInfo,
  type BundledFontData,
  type WasmOutputSpec,
} from './wasmWorkerTypes.ts';

const VIEWER_RESOURCE_URI = 'ui://openscad/viewer.html';
const SERVER_INFO = { name: 'openscad-preview', version: '1.5.0' };
const NODE_RUNTIME_INFO = detectNodeRuntimeInfo();
const MAX_INLINE_MESH_BYTES = 750 * 1024; // Stay well under Antigravity's 1 MiB trajectory step limit
const VALID_DEFINE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_DEFERRED_CACHE_MAX_ENTRIES = 64;
const SERVER_DEFERRED_CACHE_MAX_BYTES = 48 * 1024 * 1024; // 48 MiB
const SERVER_STANDALONE_TIMELINE_MAX_MESH_BYTES = Math.floor(3.5 * 1024 * 1024); // 3.5 MiB so dual keys stay well under 10 MiB HTML cap
const SERVER_ITER_DEFERRED_ID_RE = /^iter:([0-9a-f]{64}):(iter_\d{4,}_[0-9a-f]{8})$/;
const SERVER_MAX_DIFF_CONTEXT_IDS = 16;

let clientSupportsUi = false;

function serverWithRuntimeLogs(logs: LogEntry[]): LogEntry[] {
  if (!NODE_RUNTIME_INFO.isSupported && NODE_RUNTIME_INFO.warning) {
    return [{ severity: 'warning', message: NODE_RUNTIME_INFO.warning }, ...logs];
  }
  return logs;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

let wasmPool: WasmWorkerPool | null = null;
let iterationStore: IterationStore | null = null;
let cachedFonts: BundledFontData[] | null = null;
const known2dRenderKeys = new Set<string>();

const FONTS_CONF_XML = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/fonts</dir>
  <cachedir>/tmp/fc-cache</cachedir>
  <alias>
    <family>sans-serif</family>
    <prefer><family>DejaVu Sans</family><family>Arial</family><family>Helvetica</family></prefer>
  </alias>
  <alias>
    <family>Liberation Sans</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Arial</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Helvetica</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>serif</family>
    <prefer><family>DejaVu Serif</family></prefer>
  </alias>
  <alias>
    <family>monospace</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
</fontconfig>
`;

function loadAvailableFonts(): Array<{ name: string; bytes: Uint8Array }> {
  if (cachedFonts !== null) {
    return cachedFonts;
  }
  const found: Array<{ name: string; bytes: Uint8Array }> = [];
  const seen = new Set<string>();

  const candidateDirs = [
    join(getPluginRoot(), 'fonts'),
    '/usr/share/fonts/truetype/dejavu',
    '/usr/share/fonts/truetype/liberation',
    '/System/Library/Fonts/Supplemental',
    '/Library/Fonts',
  ];

  const preferredNames = new Set([
    'DejaVuSans.ttf',
    'DejaVuSans-Bold.ttf',
    'DejaVuSerif.ttf',
    'DejaVuSansMono.ttf',
    'LiberationSans-Regular.ttf',
    'LiberationSans-Bold.ttf',
    'Arial.ttf',
    'Arial Bold.ttf',
  ]);

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        const lower = entry.toLowerCase();
        if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) continue;
        // For bundled plugin fonts dir, load all fonts; for OS dirs, load only preferred lightweight fonts
        const isBundledDir = dir === join(getPluginRoot(), 'fonts');
        if (!isBundledDir && !preferredNames.has(entry)) continue;
        if (seen.has(entry)) continue;
        const full = join(dir, entry);
        if (!statSync(full).isFile()) continue;
        seen.add(entry);
        found.push({ name: entry, bytes: new Uint8Array(readFileSync(full)) });
      }
    } catch {
      // Ignore unreadable font dirs
    }
    if (found.length > 0 && dir === join(getPluginRoot(), 'fonts')) {
      break;
    }
  }

  cachedFonts = found;
  return found;
}

interface CachedDeferredAsset {
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  dataText: string;
  byteSize: number;
}

const deferredMeshCache = new Map<string, CachedDeferredAsset>();
let deferredMeshCacheBytes = 0;
let deferredCounter = 0;

/** Maps opaque projectId -> model-authorized .scad filePath (prevents arbitrary iframe file reads) */
const authorizedProjects = new Map<string, string>();
let projectCounter = 0;

function registerAuthorizedProject(absFilePath: string): string {
  for (const [id, existing] of authorizedProjects.entries()) {
    if (existing === absFilePath) {
      return id;
    }
  }
  const id = `proj_${++projectCounter}`;
  authorizedProjects.set(id, absFilePath);
  if (authorizedProjects.size > 20) {
    const oldest = authorizedProjects.keys().next().value;
    if (oldest) authorizedProjects.delete(oldest);
  }
  return id;
}

function serverGetDeferredAsset(id: string): CachedDeferredAsset | undefined {
  const existing = deferredMeshCache.get(id);
  if (!existing) {
    return undefined;
  }
  // Promote to MRU tail
  deferredMeshCache.delete(id);
  deferredMeshCache.set(id, existing);
  return existing;
}

function serverEvictModelDeferredAssets(modelKey: string): void {
  const prefix = `iter:${modelKey}:`;
  for (const [key, val] of deferredMeshCache.entries()) {
    if (key.startsWith(prefix)) {
      deferredMeshCache.delete(key);
      deferredMeshCacheBytes = Math.max(0, deferredMeshCacheBytes - val.byteSize);
    }
  }
}

function cacheDeferredAsset(
  asset: { mode: '3d' | '2d'; format: 'off' | 'svg'; dataText: string },
  explicitId?: string
): string {
  const id = explicitId || `mesh_${++deferredCounter}`;
  const byteSize = Math.max(64, Buffer.byteLength(asset.dataText, 'utf8'));

  const prev = deferredMeshCache.get(id);
  if (prev) {
    deferredMeshCacheBytes = Math.max(0, deferredMeshCacheBytes - prev.byteSize);
    deferredMeshCache.delete(id);
  }

  while (
    deferredMeshCache.size > 0 &&
    (deferredMeshCache.size >= SERVER_DEFERRED_CACHE_MAX_ENTRIES ||
      deferredMeshCacheBytes + byteSize > SERVER_DEFERRED_CACHE_MAX_BYTES)
  ) {
    const oldestKey = deferredMeshCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = deferredMeshCache.get(oldestKey)!;
    deferredMeshCache.delete(oldestKey);
    deferredMeshCacheBytes = Math.max(0, deferredMeshCacheBytes - oldest.byteSize);
  }

  deferredMeshCache.set(id, { ...asset, byteSize });
  deferredMeshCacheBytes += byteSize;
  return id;
}

function serverMakeDiffDeferredKey(dataText: string, role: string): string {
  const digest = createHash('sha256').update(dataText, 'utf8').digest('hex').slice(0, 16);
  return `diff:${digest}:${role}`;
}

const TEXT_EXTENSIONS = new Set(['.scad', '.txt', '.dat', '.svg', '.dxf', '.off', '.csv']);

function getServerDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function getPluginRoot(): string {
  if (process.env.PLUGIN_ROOT) {
    return resolve(process.env.PLUGIN_ROOT);
  }
  return resolve(getServerDir(), '..');
}

function resolveWasmDir(): string {
  const candidates = [
    process.env.OPENSCAD_WASM_DIR,
    join(getPluginRoot(), 'wasm'),
    resolve(getPluginRoot(), '..', 'dist', 'wasm'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (existsSync(join(dir, 'openscad.js')) && existsSync(join(dir, 'openscad.wasm'))) {
      return dir;
    }
  }
  return join(getPluginRoot(), 'wasm');
}

function getWasmPool(): WasmWorkerPool {
  if (!wasmPool) {
    wasmPool = new WasmWorkerPool({
      wasmDir: resolveWasmDir(),
      workerScriptPath: resolveWorkerScriptPath(getServerDir(), getPluginRoot()),
      fonts: loadAvailableFonts(),
      fontsConfXml: FONTS_CONF_XML,
    });
  }
  return wasmPool;
}

function getIterationStore(): IterationStore {
  if (!iterationStore) {
    iterationStore = new IterationStore();
  }
  return iterationStore;
}

function remember2dRenderKey(key: string): void {
  known2dRenderKeys.add(key);
  if (known2dRenderKeys.size > 64) {
    const oldest = known2dRenderKeys.values().next().value;
    if (oldest) known2dRenderKeys.delete(oldest);
  }
}

function isWithinRealRoot(realRoot: string, candidatePath: string): string | null {
  try {
    const realCand = realpathSync(candidatePath);
    const rel = relative(realRoot, realCand).replace(/\\/g, '/');
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      return null;
    }
    return rel;
  } catch {
    return null;
  }
}

function collectLocalFileBundle(entryFilePath: string): {
  absEntry: string;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
} {
  const resolvedEntry = resolve(entryFilePath);
  if (!resolvedEntry.toLowerCase().endsWith('.scad')) {
    throw new Error(`Entry file must be a .scad file: "${entryFilePath}"`);
  }
  if (!existsSync(resolvedEntry) || !statSync(resolvedEntry).isFile()) {
    throw new Error(`OpenSCAD file not found: "${entryFilePath}"`);
  }

  const realEntry = realpathSync(resolvedEntry);
  const realRoot = dirname(realEntry);
  const visited = new Set<string>();
  const queue: string[] = [realEntry];
  const files: WorkspaceFilePayload[] = [];
  let entrySource = '';

  while (queue.length > 0 && files.length < 200) {
    const curr = queue.shift()!;
    if (visited.has(curr) || !existsSync(curr)) {
      continue;
    }

    const relPath = isWithinRealRoot(realRoot, curr);
    if (!relPath) {
      continue;
    }
    const realCurr = realpathSync(curr);
    if (visited.has(realCurr)) {
      continue;
    }
    visited.add(realCurr);

    const lower = relPath.toLowerCase();
    const isText = Array.from(TEXT_EXTENSIONS).some((ext) => lower.endsWith(ext));
    let textContent: string | undefined;
    if (isText) {
      textContent = readFileSync(realCurr, 'utf8');
      if (realCurr === realEntry) {
        entrySource = textContent;
      }
      files.push({ path: relPath, content: textContent, encoding: 'utf8' });
    } else {
      const bin = readFileSync(realCurr);
      files.push({ path: relPath, content: bin.toString('base64'), encoding: 'base64' });
    }

    if (textContent !== undefined && lower.endsWith('.scad')) {
      for (const dep of extractDependencies(textContent)) {
        const candidates = [resolve(dirname(realCurr), dep.path), resolve(realRoot, dep.path)];
        for (const candidate of candidates) {
          if (
            existsSync(candidate) &&
            statSync(candidate).isFile() &&
            isWithinRealRoot(realRoot, candidate)
          ) {
            queue.push(candidate);
            break;
          }
        }
      }
    }
  }

  return {
    absEntry: realEntry,
    entryFile: relative(realRoot, realEntry).replace(/\\/g, '/'),
    sourceCode: entrySource,
    files,
  };
}

async function runOpenScad(params: {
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
  supersedeGroupId?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<WasmRenderResponse> {
  return await getWasmPool().render(params);
}

function serverBuildDefineArgs(
  backend: RenderBackend,
  overrides: Record<string, CustomizerOverrideValue>
): string[] {
  const args = [`--backend=${backend}`];
  for (const [k, v] of Object.entries(overrides)) {
    if (VALID_DEFINE_KEY.test(k)) {
      args.push('-D', `${k}=${formatOpenScadValue(v)}`);
    }
  }
  return args;
}

async function serverRenderOffWith2dFallback(params: {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  overrides: Record<string, CustomizerOverrideValue>;
  timeoutMs?: number;
  supersedeKey?: string;
  supersedeGroupId?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<{
  result: WasmRenderResponse;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
}> {
  const baseArgs = serverBuildDefineArgs(params.backend, params.overrides);
  const precomputedDepsHash = computeDepsSha256({
    entryFile: params.entryFile,
    files: params.files,
    overrides: params.overrides,
  });
  const known2dKey = `${precomputedDepsHash}:${params.backend}`;
  const prefer2dDirect = known2dRenderKeys.has(known2dKey);
  const initialFmt: 'off' | 'svg' = prefer2dDirect ? 'svg' : 'off';

  let result = await runOpenScad({
    files: params.files,
    entryFile: params.entryFile,
    backend: params.backend,
    args: [...baseArgs],
    overrides: params.overrides,
    outputs: [{ path: `/out/model.${initialFmt}`, exportFormat: initialFmt }],
    timeoutMs: params.timeoutMs,
    supersedeKey: params.supersedeKey,
    supersedeGroupId: params.supersedeGroupId,
    requestKey: params.requestKey,
    rpcRequestId: params.rpcRequestId,
  });

  let mode: '3d' | '2d' = initialFmt === 'svg' ? '2d' : '3d';
  let format: 'off' | 'svg' = initialFmt;

  if (
    !result.ok &&
    !result.cancelled &&
    !result.timedOut &&
    format === 'off' &&
    result.rawOutput.some((l) => /not a 3D object/i.test(l))
  ) {
    result = await runOpenScad({
      files: params.files,
      entryFile: params.entryFile,
      backend: params.backend,
      args: [...baseArgs],
      overrides: params.overrides,
      outputs: [{ path: '/out/model.svg', exportFormat: 'svg' }],
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      supersedeGroupId: params.supersedeGroupId,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    mode = '2d';
    format = 'svg';
    if (result.ok) {
      remember2dRenderKey(known2dKey);
    }
  }

  return { result, mode, format };
}

function sanitizeOverrides(
  raw: unknown
): Record<string, number | boolean | string | number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, number | boolean | string | number[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_DEFINE_KEY.test(k)) {
      continue;
    }
    if (
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      typeof v === 'string' ||
      (Array.isArray(v) && v.every((item) => typeof item === 'number'))
    ) {
      clean[k] = v as number | boolean | string | number[];
    }
  }
  return clean;
}

function serverIsValidIterationId(id: string): boolean {
  return id === 'git_head' || isValidIterationId(id);
}

function serverResolveAuthorizedFileForModel(
  modelKey: string,
  projectId?: string
): string | undefined {
  if (projectId) {
    const projPath = authorizedProjects.get(projectId);
    if (!projPath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }
    const expectedKey = computeModelKey({ filePath: projPath }).modelKey;
    if (modelKey && modelKey !== expectedKey) {
      throw new Error(`projectId "${projectId}" does not match modelKey "${modelKey}".`);
    }
    return projPath;
  }

  if (modelKey && isValidModelKey(modelKey)) {
    const info = getIterationStore().getModelInfo(modelKey);
    if (info?.filePath && info.filePath.toLowerCase().endsWith('.scad')) {
      if (existsSync(info.filePath)) {
        const real = realpathSync(info.filePath);
        if (computeModelKey({ filePath: real }).modelKey === modelKey) {
          return real;
        }
        return undefined;
      }
      return info.filePath;
    }
  }

  return undefined;
}

function serverResolveGitHeadSummary(
  absFilePath: string | undefined,
  displayName: string,
  defaultMode: '3d' | '2d',
  ref = 'HEAD'
): { summary: IterationSummary; sourceCode: string; ref: string } | null {
  if (!absFilePath || !existsSync(absFilePath)) {
    return null;
  }
  const gitRes = readFileAtGitRefNode(absFilePath, ref);
  if (!gitRes.ok) {
    return null;
  }

  let headFiles: WorkspaceFilePayload[];
  let entryFile = basename(absFilePath) || 'main.scad';
  try {
    const bundle = collectLocalFileBundle(absFilePath);
    entryFile = bundle.entryFile;
    headFiles = bundle.files.map((f) =>
      f.path === entryFile ? { ...f, content: gitRes.content, encoding: 'utf8' as const } : f
    );
  } catch {
    headFiles = [{ path: entryFile, content: gitRes.content, encoding: 'utf8' }];
  }

  const headDepsSha256 = computeDepsSha256({
    entryFile,
    files: headFiles,
    overrides: {},
  });

  const headDescription =
    normalizeIterationDescription(gitRes.commitSubject) ?? `Git ${gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref} baseline`;

  return {
    summary: {
      id: 'git_head',
      index: 0,
      label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
      timestamp: 0,
      trigger: 'git_head',
      status: 'ok',
      mode: defaultMode,
      depsSha256: headDepsSha256,
      displayName,
      description: headDescription,
      hasCachedMesh: false,
    },
    sourceCode: gitRes.content,
    ref: gitRes.ref,
  };
}

function serverBuildTimelineMetadata(params: {
  modelKey: string;
  isInline: boolean;
  absFilePath?: string;
  displayName: string;
  activeIterationId?: string;
  recordedIterations?: IterationSummary[];
  ref?: string;
}): TimelineMetadata {
  const store = getIterationStore();
  const recorded = params.recordedIterations ?? store.listIterations(params.modelKey);
  const persistedPins = store.getPins(params.modelKey);
  const latestMode: '3d' | '2d' =
    recorded.length > 0 ? recorded[recorded.length - 1].mode : '3d';

  const gitHead = !params.isInline
    ? serverResolveGitHeadSummary(
        params.absFilePath,
        params.displayName,
        latestMode,
        params.ref ?? 'HEAD'
      )
    : null;

  const iterations: IterationSummary[] = gitHead ? [gitHead.summary, ...recorded] : [...recorded];

  return {
    modelKey: params.modelKey,
    hasGitHead: Boolean(gitHead),
    isInline: params.isInline,
    iterations,
    ...(params.activeIterationId ? { activeIterationId: params.activeIterationId } : {}),
    persistedPins,
  };
}

function serverBuildStandaloneTimeline(params: {
  modelKey: string;
  timeline: TimelineMetadata;
  activeIds: readonly string[];
  inlineMeshes?: Record<string, string>;
  inlineSources?: Record<string, string>;
}): StandaloneTimelineEntry[] {
  const store = getIterationStore();
  const selected = selectStandaloneTimelineEntries(
    params.timeline.iterations,
    params.activeIds,
    STANDALONE_MAX_ITERATIONS
  );

  interface HydratedSlot {
    entry: StandaloneTimelineEntry;
    candidateMesh?: string;
  }

  const slots: HydratedSlot[] = selected.map((summary) => {
    const inlineMesh =
      params.inlineMeshes && Object.hasOwn(params.inlineMeshes, summary.id)
        ? params.inlineMeshes[summary.id]
        : undefined;
    const inlineSource =
      params.inlineSources && Object.hasOwn(params.inlineSources, summary.id)
        ? params.inlineSources[summary.id]
        : undefined;

    if (summary.id === 'git_head') {
      return {
        entry: {
          ...summary,
          ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
          hasCachedMesh: Boolean(inlineMesh),
        },
        candidateMesh: inlineMesh,
      };
    }

    if (isValidIterationId(summary.id)) {
      const loaded = store.getIteration(params.modelKey, summary.id);
      if (loaded) {
        const mesh = inlineMesh ?? loaded.dataText;
        return {
          entry: {
            ...loaded.summary,
            sourceCode: loaded.sourceCode,
            logs: loaded.logs,
            hasCachedMesh: false,
          },
          candidateMesh: mesh,
        };
      }
    }

    return {
      entry: {
        ...summary,
        ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
        hasCachedMesh: false,
      },
      candidateMesh: inlineMesh,
    };
  });

  // Hydrate meshes within 3.5 MiB budget: activeIds first, then remaining newest-first
  const activeSet = new Set(params.activeIds);
  const priorityOrder: number[] = [];
  for (let i = 0; i < slots.length; i++) {
    if (activeSet.has(slots[i].entry.id)) {
      priorityOrder.push(i);
    }
  }
  for (let i = slots.length - 1; i >= 0; i--) {
    if (!activeSet.has(slots[i].entry.id)) {
      priorityOrder.push(i);
    }
  }

  let usedMeshBytes = 0;
  for (const idx of priorityOrder) {
    const slot = slots[idx];
    if (!slot.candidateMesh) continue;
    const bytes = Buffer.byteLength(slot.candidateMesh, 'utf8');
    if (usedMeshBytes + bytes <= SERVER_STANDALONE_TIMELINE_MAX_MESH_BYTES) {
      slot.entry.dataText = slot.candidateMesh;
      slot.entry.hasCachedMesh = true;
      usedMeshBytes += bytes;
    } else {
      slot.entry.hasCachedMesh = false;
    }
  }

  return slots.map((s) => s.entry);
}

async function serverResolvePersistedIterationMesh(
  modelKey: string,
  iterationId: string,
  options?: {
    timeoutMs?: number;
    supersedeKey?: string;
    supersedeGroupId?: string;
    requestKey?: string;
    rpcRequestId?: string | number;
  }
): Promise<{
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  dataText: string;
  bounds?: BoundingBox;
  triangleCount?: number;
  cacheHit: boolean;
} | null> {
  if (!isValidModelKey(modelKey) || !isValidIterationId(iterationId)) {
    return null;
  }
  const store = getIterationStore();
  const loaded = store.getIteration(modelKey, iterationId);
  if (!loaded || loaded.summary.status !== 'ok') {
    return null;
  }
  if (!loaded.needsRerender && loaded.dataText !== undefined) {
    return {
      mode: loaded.summary.mode,
      format: loaded.format,
      dataText: loaded.dataText,
      bounds: loaded.summary.bounds,
      triangleCount: loaded.summary.triangleCount,
      cacheHit: true,
    };
  }

  // Transparently re-render evicted mesh from stored .scad bundle via WASM
  const rendered = await serverRenderOffWith2dFallback({
    files: loaded.files,
    entryFile: loaded.entryFile,
    backend: loaded.backend,
    overrides: loaded.overrides,
    timeoutMs: options?.timeoutMs,
    supersedeKey: options?.supersedeKey,
    supersedeGroupId: options?.supersedeGroupId,
    requestKey: options?.requestKey,
    rpcRequestId: options?.rpcRequestId,
  });

  if (!rendered.result.ok || !rendered.result.data) {
    return null;
  }

  const dataText = Buffer.from(rendered.result.data).toString('utf8');
  let bounds: BoundingBox | undefined = loaded.summary.bounds;
  let triangleCount: number | undefined = loaded.summary.triangleCount;
  if (rendered.format === 'off') {
    try {
      const parsed = parseOffMesh(dataText);
      bounds = parsed.bounds;
      triangleCount = parsed.triangleCount;
    } catch {
      // Preserve prior metadata if parse fails
    }
  }

  store.cacheIterationMesh(modelKey, iterationId, {
    mode: rendered.mode,
    format: rendered.format,
    dataText,
    bounds,
    triangleCount,
  });

  return {
    mode: rendered.mode,
    format: rendered.format,
    dataText,
    bounds,
    triangleCount,
    cacheHit: rendered.result.cacheHit,
  };
}

interface ServerDiffChannelBudgetResult {
  dataText?: string;
  headDataText?: string;
  unchangedDataText?: string;
  addedDataText?: string;
  removedDataText?: string;
  meshDeferred: boolean;
  deferredMeshId?: string;
  headMeshDeferred: boolean;
  deferredHeadMeshId?: string;
  unchangedMeshDeferred?: boolean;
  deferredUnchangedMeshId?: string;
  addedMeshDeferred?: boolean;
  deferredAddedMeshId?: string;
  removedMeshDeferred?: boolean;
  deferredRemovedMeshId?: string;
}

function serverApplyDiffInlineBudget(params: {
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  computationMode: DiffComputationMode;
  omitLargeMesh: boolean;
  afterText: string;
  beforeText: string;
  unchangedText?: string;
  addedText?: string;
  removedText?: string;
  afterDeferredKey?: string;
  beforeDeferredKey?: string;
}): ServerDiffChannelBudgetResult {
  const isCsg3 = params.computationMode === 'csg3';
  const unchangedStr = isCsg3 ? (params.unchangedText ?? '') : undefined;
  const addedStr = isCsg3 ? (params.addedText ?? '') : undefined;
  const removedStr = isCsg3 ? (params.removedText ?? '') : undefined;

  let totalBytes =
    Buffer.byteLength(params.afterText, 'utf8') + Buffer.byteLength(params.beforeText, 'utf8');
  if (unchangedStr) totalBytes += Buffer.byteLength(unchangedStr, 'utf8');
  if (addedStr) totalBytes += Buffer.byteLength(addedStr, 'utf8');
  if (removedStr) totalBytes += Buffer.byteLength(removedStr, 'utf8');

  if (!params.omitLargeMesh || totalBytes <= MAX_INLINE_MESH_BYTES) {
    return {
      dataText: params.afterText,
      headDataText: params.beforeText,
      ...(isCsg3
        ? {
            unchangedDataText: unchangedStr,
            addedDataText: addedStr,
            removedDataText: removedStr,
            unchangedMeshDeferred: false,
            addedMeshDeferred: false,
            removedMeshDeferred: false,
          }
        : {}),
      meshDeferred: false,
      headMeshDeferred: false,
    };
  }

  // Defer ALL non-empty channels together (preserving pre-M4 viewer.ts compatibility on dataText+headDataText)
  const afterKey = params.afterDeferredKey || serverMakeDiffDeferredKey(params.afterText, 'after');
  const beforeKey =
    params.beforeDeferredKey || serverMakeDiffDeferredKey(params.beforeText, 'before');

  const deferredMeshId = cacheDeferredAsset(
    { mode: params.mode, format: params.format, dataText: params.afterText },
    afterKey
  );
  const deferredHeadMeshId = cacheDeferredAsset(
    { mode: params.mode, format: params.format, dataText: params.beforeText },
    beforeKey
  );

  const out: ServerDiffChannelBudgetResult = {
    dataText: undefined,
    headDataText: undefined,
    meshDeferred: true,
    deferredMeshId,
    headMeshDeferred: true,
    deferredHeadMeshId,
  };

  if (isCsg3) {
    if (unchangedStr && unchangedStr.length > 0) {
      out.unchangedDataText = undefined;
      out.unchangedMeshDeferred = true;
      out.deferredUnchangedMeshId = cacheDeferredAsset(
        { mode: params.mode, format: params.format, dataText: unchangedStr },
        serverMakeDiffDeferredKey(unchangedStr, 'unchanged')
      );
    } else {
      out.unchangedDataText = '';
      out.unchangedMeshDeferred = false;
    }

    if (addedStr && addedStr.length > 0) {
      out.addedDataText = undefined;
      out.addedMeshDeferred = true;
      out.deferredAddedMeshId = cacheDeferredAsset(
        { mode: params.mode, format: params.format, dataText: addedStr },
        serverMakeDiffDeferredKey(addedStr, 'added')
      );
    } else {
      out.addedDataText = '';
      out.addedMeshDeferred = false;
    }

    if (removedStr && removedStr.length > 0) {
      out.removedDataText = undefined;
      out.removedMeshDeferred = true;
      out.deferredRemovedMeshId = cacheDeferredAsset(
        { mode: params.mode, format: params.format, dataText: removedStr },
        serverMakeDiffDeferredKey(removedStr, 'removed')
      );
    } else {
      out.removedDataText = '';
      out.removedMeshDeferred = false;
    }
  }

  return out;
}

function serverWriteFileAtomic(absPath: string, content: string): void {
  const dir = dirname(absPath);
  const tmpPath = join(
    dir,
    `.${basename(absPath)}.openscad-restore-${process.pid}-${Date.now()}.tmp`
  );
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

async function evaluateScad(params: {
  code?: string;
  filePath?: string;
  projectId?: string;
  displayName?: string;
  backend?: RenderBackend;
  overrides?: Record<string, CustomizerOverrideValue>;
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg';
  omitLargeMesh?: boolean;
  writeHtmlPreview?: boolean;
  outputHtmlPath?: string;
  recordTrigger?: 'llm' | 'manual' | 'customizer_save';
  changeDescription?: string;
  requestKey?: string;
  supersedeKey?: string;
  timeoutMs?: number;
  rpcRequestId?: string | number;
}) {
  const start = performance.now();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let sourceCode = params.code ?? '';
  let files: WorkspaceFilePayload[] = [];
  let projectId: string | undefined = params.projectId;
  let absEntry: string | undefined;

  if (!params.filePath && !projectId && !sourceCode.trim()) {
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: 'No OpenSCAD file selected. Open a .scad file in the workspace or ask the agent to preview a .scad file or OpenSCAD code snippet.',
        },
      ],
      structuredContent: {
        ok: true,
        empty: true,
        displayName: 'OpenSCAD Preview',
        sourceCode: '',
        parameters: [],
        overrides: {},
        logs: [],
        durationMs: 0,
      },
    };
  }

  try {
    const resolvedFilePath =
      params.filePath ?? (projectId ? authorizedProjects.get(projectId) : undefined);

    if (projectId && !resolvedFilePath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }

    if (resolvedFilePath) {
      const bundle = collectLocalFileBundle(resolvedFilePath);
      absEntry = bundle.absEntry;
      entryFile = bundle.entryFile;
      sourceCode = bundle.sourceCode;
      files = bundle.files;
      displayName = params.displayName || entryFile;
      projectId = registerAuthorizedProject(bundle.absEntry);
    } else {
      files = [{ path: entryFile, content: sourceCode, encoding: 'utf8' }];
    }

    const shouldRecord =
      Boolean(params.recordTrigger) &&
      (!params.exportFormat || params.exportFormat === 'off' || params.exportFormat === 'svg');
    const modelIdentity = computeModelKey({
      filePath: absEntry,
      displayName,
    });

    const parameters = parseCustomizerParameters(sourceCode);
    const baseArgs = serverBuildDefineArgs(backend, overrides);

    const precomputedDepsHash = computeDepsSha256({ entryFile, files, overrides });
    const known2dKey = `${precomputedDepsHash}:${backend}`;
    const prefer2dDirect = !params.exportFormat && known2dRenderKeys.has(known2dKey);

    const fmt = params.exportFormat ?? (prefer2dDirect ? 'svg' : 'off');
    const flagMap = { off: 'off', stl: 'binstl', '3mf': '3mf', svg: 'svg' } as const;
    let result = await runOpenScad({
      files,
      entryFile,
      backend,
      args: [...baseArgs],
      overrides,
      outputs: [{ path: `/out/model.${fmt}`, exportFormat: flagMap[fmt] }],
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    let mode: '3d' | '2d' = fmt === 'svg' ? '2d' : '3d';
    let actualFormat: 'off' | 'stl' | '3mf' | 'svg' = fmt;

    if (
      !result.ok &&
      !result.cancelled &&
      !result.timedOut &&
      !params.exportFormat &&
      actualFormat === 'off' &&
      result.rawOutput.some((l) => /not a 3D object/i.test(l))
    ) {
      result = await runOpenScad({
        files,
        entryFile,
        backend,
        args: [...baseArgs],
        overrides,
        outputs: [{ path: '/out/model.svg', exportFormat: 'svg' }],
        timeoutMs: params.timeoutMs,
        supersedeKey: params.supersedeKey,
        requestKey: params.requestKey,
        rpcRequestId: params.rpcRequestId,
      });
      mode = '2d';
      actualFormat = 'svg';
      if (result.ok) {
        remember2dRenderKey(known2dKey);
      }
    }

    // Measure render duration BEFORE disk persistence or HTML export so cache hits stay <10 ms
    const durationMs = Math.round(performance.now() - start);
    if (!result.ok || !result.data) {
      const errText =
        result.error ||
        result.logs.find((l) => l.severity === 'error')?.message ||
        'OpenSCAD failed to produce geometry.';
      const prefix = result.cancelled
        ? 'OpenSCAD render cancelled'
        : result.timedOut
          ? 'OpenSCAD render timed out'
          : 'OpenSCAD render failed';

      let errorTimeline: TimelineMetadata | undefined;
      let recordedErrorId: string | undefined;
      if (shouldRecord && !result.cancelled && !result.superseded && params.recordTrigger) {
        try {
          const rec = getIterationStore().recordIteration({
            filePath: absEntry,
            displayName,
            trigger: params.recordTrigger,
            status: 'error',
            mode,
            format: mode === '2d' ? 'svg' : 'off',
            backend,
            depsSha256: result.depsSha256,
            entryFile,
            sourceCode,
            files,
            overrides,
            parameters,
            logs: result.logs,
            errorSummary: errText,
            ...(params.changeDescription ? { description: params.changeDescription } : {}),
          });
          recordedErrorId = rec.iteration.id;
          errorTimeline = serverBuildTimelineMetadata({
            modelKey: rec.modelKey,
            isInline: rec.isInline,
            absFilePath: absEntry,
            displayName,
            activeIterationId: rec.iteration.id,
            recordedIterations: rec.iterations,
          });
        } catch {
          // Never mask original render error if timeline storage fails
        }
      }

      return {
        isError: !result.cancelled,
        content: [{ type: 'text', text: `${prefix} (${durationMs} ms): ${errText}` }],
        structuredContent: {
          ok: false,
          cancelled: Boolean(result.cancelled),
          superseded: Boolean(result.superseded),
          timedOut: Boolean(result.timedOut),
          error: errText,
          displayName,
          sourceCode,
          projectId,
          ...(shouldRecord ? { modelKey: modelIdentity.modelKey } : {}),
          ...(recordedErrorId ? { iterationId: recordedErrorId } : {}),
          ...(errorTimeline ? { timeline: errorTimeline } : {}),
          parameters,
          overrides,
          logs: result.logs,
          durationMs,
          depsSha256: result.depsSha256,
          cacheHit: false,
        },
      };
    }

    let summary = `Rendered ${displayName} (${mode.toUpperCase()} ${actualFormat.toUpperCase()}) in ${durationMs} ms.`;
    let bounds: BoundingBox | undefined;
    let triangleCount: number | undefined;
    let dataText: string | undefined;
    let fullDataText: string | undefined;
    let dataBase64: string | undefined;
    let deferredMeshId: string | undefined;

    if (actualFormat === 'off') {
      const offStr = Buffer.from(result.data).toString('utf8');
      fullDataText = offStr;
      const mesh = parseOffMesh(offStr);
      bounds = mesh.bounds;
      triangleCount = mesh.triangleCount;
      const [sx, sy, sz] = mesh.bounds.size;
      summary =
        `Rendered ${displayName} in ${durationMs} ms${result.cacheHit ? ' (cached)' : ''} — ` +
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm, ` +
        `${mesh.triangleCount.toLocaleString()} triangles.`;
    } else if (actualFormat === 'svg') {
      fullDataText = Buffer.from(result.data).toString('utf8');
    } else {
      dataBase64 = Buffer.from(result.data).toString('base64');
    }

    let timeline: TimelineMetadata | undefined;
    let activeIterationId: string | undefined;
    let recordedModelKey: string | undefined;
    let activeDescription: string | undefined = normalizeIterationDescription(
      params.changeDescription
    );

    if (
      shouldRecord &&
      params.recordTrigger &&
      (actualFormat === 'off' || actualFormat === 'svg') &&
      fullDataText !== undefined
    ) {
      try {
        const rec = getIterationStore().recordIteration({
          filePath: absEntry,
          displayName,
          trigger: params.recordTrigger,
          status: 'ok',
          mode,
          format: actualFormat,
          backend,
          depsSha256: result.depsSha256,
          entryFile,
          sourceCode,
          files,
          overrides,
          parameters,
          logs: result.logs,
          triangleCount,
          bounds,
          ...(params.changeDescription ? { description: params.changeDescription } : {}),
          dataText: fullDataText,
        });
        recordedModelKey = rec.modelKey;
        activeIterationId = rec.iteration.id;
        activeDescription = rec.iteration.description ?? activeDescription;
        timeline = serverBuildTimelineMetadata({
          modelKey: rec.modelKey,
          isInline: rec.isInline,
          absFilePath: absEntry,
          displayName,
          activeIterationId: rec.iteration.id,
          recordedIterations: rec.iterations,
        });
      } catch {
        // Proceed without failing render if disk store is unavailable
      }
    }

    if ((actualFormat === 'off' || actualFormat === 'svg') && fullDataText !== undefined) {
      const byteLen = Buffer.byteLength(fullDataText, 'utf8');
      if (!params.omitLargeMesh || byteLen <= MAX_INLINE_MESH_BYTES) {
        dataText = fullDataText;
      } else {
        const iterDeferredKey =
          recordedModelKey && activeIterationId
            ? `iter:${recordedModelKey}:${activeIterationId}`
            : undefined;
        deferredMeshId = cacheDeferredAsset(
          { mode, format: actualFormat, dataText: fullDataText },
          iterDeferredKey
        );
      }
    }

    const warnCount = result.logs.filter((l) => l.severity === 'warning').length;
    if (warnCount > 0) {
      summary += ` (${warnCount} warning${warnCount === 1 ? '' : 's'})`;
    }

    const structuredContent: Record<string, unknown> = {
      ok: true,
      mode,
      format: actualFormat,
      displayName,
      sourceCode,
      projectId,
      ...(recordedModelKey ? { modelKey: recordedModelKey } : {}),
      ...(activeIterationId ? { iterationId: activeIterationId } : {}),
      ...(activeDescription ? { description: activeDescription } : {}),
      parameters,
      overrides,
      bounds,
      triangleCount,
      logs: serverWithRuntimeLogs(result.logs),
      durationMs,
      cacheHit: result.cacheHit,
      depsSha256: result.depsSha256,
      dataText,
      dataBase64,
      meshDeferred: (actualFormat === 'off' || actualFormat === 'svg') && dataText === undefined,
      deferredMeshId,
      ...(timeline ? { timeline } : {}),
    };

    if (
      (params.writeHtmlPreview || params.outputHtmlPath) &&
      (actualFormat === 'off' || actualFormat === 'svg') &&
      fullDataText
    ) {
      try {
        let standaloneTimeline: StandaloneTimelineEntry[] | undefined;
        let htmlTimeline: TimelineMetadata | undefined = timeline;

        if (timeline && recordedModelKey) {
          let inlineSources: Record<string, string> | undefined;
          if (timeline.hasGitHead && absEntry) {
            const gitHeadRes = readFileAtGitRefNode(absEntry, 'HEAD');
            if (gitHeadRes.ok) {
              inlineSources = { git_head: gitHeadRes.content };
            }
          }
          standaloneTimeline = serverBuildStandaloneTimeline({
            modelKey: recordedModelKey,
            timeline,
            activeIds: activeIterationId ? [activeIterationId] : [],
            inlineMeshes: activeIterationId ? { [activeIterationId]: fullDataText } : undefined,
            inlineSources,
          });
          htmlTimeline = {
            ...timeline,
            standaloneEntries: standaloneTimeline,
          };
        }

        const previewHtmlPath = writeStandalonePreviewHtml(
          {
            ...structuredContent,
            dataText: fullDataText,
            meshDeferred: false,
            deferredMeshId: undefined,
            ...(htmlTimeline ? { timeline: htmlTimeline } : {}),
            ...(standaloneTimeline ? { standaloneTimeline } : {}),
          },
          displayName,
          params.outputHtmlPath,
          absEntry ? dirname(absEntry) : undefined
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        summary += `\n(Warning: could not write standalone HTML preview: ${msg})`;
      }
    }

    return {
      isError: false,
      content: [{ type: 'text', text: summary }],
      structuredContent,
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const errText = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `OpenSCAD render error (${durationMs} ms, ${NODE_RUNTIME_INFO.label}): ${errText}` }],
      structuredContent: {
        ok: false,
        error: errText,
        runtime: NODE_RUNTIME_INFO.label,
        displayName,
        sourceCode,
        projectId,
        parameters: [],
        overrides,
        logs: serverWithRuntimeLogs([{ severity: 'error' as const, message: errText }]),
        durationMs,
      },
    };
  }
}

function getViewerHtml(): string {
  return readFileSync(join(getServerDir(), 'viewer.html'), 'utf8');
}

function escapeJsonForScriptTag(json: string): string {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const SERVER_STANDALONE_HTML_MARKERS = [
  '__OPENSCAD_PRELOADED_PAYLOAD__',
  'OpenSCAD 3D Preview',
] as const;
const SERVER_STANDALONE_HTML_MAX_OVERWRITE_BYTES = 12 * 1024 * 1024;

function serverAssertNoSymlinkBelowRoot(candidatePath: string, matchedRealRoot: string): void {
  let cur = resolve(candidatePath);
  for (;;) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cur);
        if (parent === cur) {
          return;
        }
        cur = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write standalone HTML preview through symlink: "${cur}"`);
    }

    // Stop once we reach the authorized root itself so OS-level symlinks above the
    // root (such as /var -> /private/var on macOS) are not treated as user symlinks.
    if (realpathSync(cur) === matchedRealRoot) {
      return;
    }

    const parent = dirname(cur);
    if (parent === cur) {
      return;
    }
    cur = parent;
  }
}

function serverResolveSafeStandaloneHtmlPath(
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string
): { targetPath: string; matchedRealRoot: string } {
  const previewTmpRaw = join(tmpdir(), 'openscad-preview');
  try {
    const tmpSt = lstatSync(previewTmpRaw);
    if (tmpSt.isSymbolicLink()) {
      throw new Error(
        `Refusing to write standalone HTML preview: temporary preview directory is a symlink ("${previewTmpRaw}")`
      );
    }
    if (!tmpSt.isDirectory()) {
      throw new Error(
        `Refusing to write standalone HTML preview: temporary preview path is not a directory ("${previewTmpRaw}")`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      mkdirSync(previewTmpRaw, { recursive: true });
    } else {
      throw err;
    }
  }
  const realPreviewTmpRoot = realpathSync(previewTmpRaw);

  const allowedRealRoots: string[] = [realPreviewTmpRoot];
  let realWorkspaceRoot: string | undefined;
  if (workspaceRoot && workspaceRoot.trim()) {
    realWorkspaceRoot = realpathSync(resolve(workspaceRoot));
    if (!allowedRealRoots.includes(realWorkspaceRoot)) {
      allowedRealRoots.unshift(realWorkspaceRoot);
    }
  }

  let candidateRaw: string;
  if (requestedPath !== undefined) {
    const trimmed = requestedPath.trim();
    if (!trimmed) {
      throw new Error('outputHtmlPath must be a non-empty path.');
    }
    if (trimmed.includes('\0')) {
      throw new Error('outputHtmlPath must not contain null bytes.');
    }
    if (/[\\/]$/.test(trimmed)) {
      throw new Error('outputHtmlPath must point to an .html or .htm file, not a directory.');
    }
    candidateRaw = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(realWorkspaceRoot ?? realPreviewTmpRoot, trimmed);
    const ext = extname(candidateRaw).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw new Error(
        `outputHtmlPath must use a .html or .htm extension (got "${ext || '(none)'}").`
      );
    }
  } else {
    const safeStem =
      basename(displayName)
        .replace(/\.scad$/i, '')
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^\.+/, '') || 'model';
    candidateRaw = join(realPreviewTmpRoot, `${safeStem}.preview.html`);
  }

  // Walk upward to the deepest existing ancestor via lstatSync to reject target/ancestor
  // symlinks and resolve the canonical destination before creating directories.
  const missingSegments: string[] = [];
  let deepestExisting = candidateRaw;
  let deepestSt: ReturnType<typeof lstatSync>;
  for (;;) {
    try {
      deepestSt = lstatSync(deepestExisting);
      if (deepestSt.isSymbolicLink()) {
        throw new Error(
          `Refusing to write standalone HTML preview through symlink: "${deepestExisting}"`
        );
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(deepestExisting);
        if (parent === deepestExisting) {
          throw new Error(`No existing ancestor directory for outputHtmlPath: "${candidateRaw}"`);
        }
        missingSegments.unshift(basename(deepestExisting));
        deepestExisting = parent;
        continue;
      }
      throw err;
    }
  }

  if (missingSegments.length > 0 && !deepestSt.isDirectory()) {
    throw new Error(
      `Parent path for standalone HTML preview is not a directory: "${deepestExisting}"`
    );
  }

  const realDeepest = realpathSync(deepestExisting);
  const canonicalTarget =
    missingSegments.length > 0 ? join(realDeepest, ...missingSegments) : realDeepest;

  let matchedRealRoot: string | undefined;
  for (const root of allowedRealRoots) {
    const rel = relative(root, canonicalTarget);
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      matchedRealRoot = root;
      break;
    }
  }
  if (!matchedRealRoot) {
    throw new Error(
      realWorkspaceRoot
        ? `Refusing to write standalone HTML preview outside the active workspace or temporary preview directory: "${requestedPath ?? candidateRaw}"`
        : `Refusing to write standalone HTML preview outside the temporary preview directory (${realPreviewTmpRoot}): "${requestedPath ?? candidateRaw}"`
    );
  }

  serverAssertNoSymlinkBelowRoot(candidateRaw, matchedRealRoot);
  serverAssertNoSymlinkBelowRoot(canonicalTarget, matchedRealRoot);

  // Refuse to overwrite existing files that are not OpenSCAD preview HTML outputs.
  try {
    const existingSt = lstatSync(canonicalTarget);
    if (existingSt.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symlink with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (!existingSt.isFile()) {
      throw new Error(
        `Refusing to overwrite non-file path with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (existingSt.size > SERVER_STANDALONE_HTML_MAX_OVERWRITE_BYTES) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
    const existingText = readFileSync(canonicalTarget, 'utf8');
    const hasMarker = SERVER_STANDALONE_HTML_MARKERS.some((marker) =>
      existingText.includes(marker)
    );
    if (!hasMarker) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  return { targetPath: canonicalTarget, matchedRealRoot };
}

function writeStandalonePreviewHtml(
  payload: Record<string, unknown>,
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string
): string {
  const { targetPath, matchedRealRoot } = serverResolveSafeStandaloneHtmlPath(
    displayName,
    requestedPath,
    workspaceRoot
  );

  mkdirSync(dirname(targetPath), { recursive: true });
  serverAssertNoSymlinkBelowRoot(targetPath, matchedRealRoot);

  const template = getViewerHtml();
  const safeJson = escapeJsonForScriptTag(JSON.stringify(payload));
  const preloadTag = `<script>window.__OPENSCAD_PRELOADED_PAYLOAD__ = ${safeJson};</script>`;
  const html = template.includes('<!--OPENSCAD_PRELOAD-->')
    ? template.replace('<!--OPENSCAD_PRELOAD-->', preloadTag)
    : template.replace('</body>', `${preloadTag}\n</body>`);
  writeFileSync(targetPath, html, 'utf8');
  return targetPath;
}

function readFileAtGitRefNode(
  absFilePath: string,
  ref = 'HEAD'
): { ok: true; content: string; ref: string; commitSubject?: string } | { ok: false; reason: string } {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return { ok: false, reason: `Invalid Git ref: "${safeRef}"` };
  }
  const realFile = realpathSync(absFilePath);
  const fileDir = dirname(realFile);
  let repoRoot: string;
  try {
    repoRoot = realpathSync(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: fileDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    );
  } catch {
    return { ok: false, reason: 'This .scad file is not inside a Git repository.' };
  }

  const relPosix = relative(repoRoot, realFile).replace(/\\/g, '/');
  if (!relPosix || relPosix.startsWith('..')) {
    return { ok: false, reason: 'File path could not be resolved inside the Git repository.' };
  }

  try {
    const content = execFileSync('git', ['show', `${safeRef}:${relPosix}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let commitSubject: string | undefined;
    try {
      const subj = execFileSync('git', ['log', '-1', '--format=%s', safeRef], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      commitSubject = normalizeIterationDescription(subj);
    } catch {
      // Optional commit subject metadata
    }
    return { ok: true, content, ref: safeRef, ...(commitSubject ? { commitSubject } : {}) };
  } catch {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${safeRef}.`,
    };
  }
}

interface ServerDiffScadSource {
  files: WorkspaceFilePayload[];
  entryFile: string;
  overrides?: Record<string, CustomizerOverrideValue>;
}

async function serverExecuteDiffComputation(params: {
  mode: '3d' | '2d';
  requestedMode: DiffComputationMode;
  beforeText: string;
  afterText: string;
  beforeScad?: ServerDiffScadSource;
  afterScad?: ServerDiffScadSource;
  backend: RenderBackend;
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<{
  ok: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  timedOut?: boolean;
  error?: string;
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  unchangedText?: string;
  addedText?: string;
  removedText?: string;
  diffStats?: ThreeWayDiffStats;
  currentMesh?: ParsedMesh;
  headMesh?: ParsedMesh;
  logs: LogEntry[];
  csgCacheHit: boolean;
}> {
  if (params.mode === '3d') {
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    const currentMesh = parseOffMesh(params.afterText);
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    const headMesh = parseOffMesh(params.beforeText);

    if (params.requestedMode === 'overlay') {
      const diffStats = computeThreeWayDiffStats({
        currentMesh,
        headMesh,
        computationMode: 'overlay',
      });
      return {
        ok: true,
        computationMode: 'overlay',
        diffStats,
        currentMesh,
        headMesh,
        logs: [],
        csgCacheHit: false,
      };
    }

    const pool = getWasmPool();
    let csgRes = await computeThreeWayMeshDiff(
      pool,
      params.beforeText,
      params.afterText,
      {
        backend: params.backend,
        timeoutMs: params.timeoutMs,
        supersedeKey: params.supersedeKey,
        requestKey: params.requestKey,
        rpcRequestId: params.rpcRequestId,
        parsedA: headMesh,
        parsedB: currentMesh,
      }
    );

    if (csgRes.cancelled || csgRes.superseded) {
      return {
        ok: false,
        cancelled: true,
        superseded: Boolean(csgRes.superseded),
        error: csgRes.error || 'OpenSCAD diff cancelled.',
        computationMode: 'overlay',
        currentMesh,
        headMesh,
        logs: csgRes.logs,
        csgCacheHit: false,
      };
    }

    // Precision rescue: OpenSCAD's ASCII .off export truncates vertices to 6 significant digits,
    // which can occasionally collapse tiny fillet/chamfer slivers on re-import. When .off CSG fails
    // with csg_failed / csg_parse_failed (and both .scad bundles are available), retry once using
    // 16-digit double-precision 3MF intermediates.
    if (
      csgRes.ok &&
      csgRes.computationMode === 'overlay' &&
      (csgRes.fallbackReason === 'csg_failed' || csgRes.fallbackReason === 'csg_parse_failed') &&
      !csgRes.timedOut &&
      params.beforeScad &&
      params.afterScad &&
      params.beforeScad.files.length > 0 &&
      params.afterScad.files.length > 0
    ) {
      const retryGroupId = pool.createSupersedeGroupId();
      if (params.supersedeKey) {
        pool.supersede(params.supersedeKey, retryGroupId);
      }
      const renderHighPrecision3mf = (src: ServerDiffScadSource) =>
        runOpenScad({
          files: src.files,
          entryFile: src.entryFile,
          backend: params.backend,
          args: [
            ...serverBuildDefineArgs(params.backend, src.overrides ?? {}),
            '-O',
            'export-3mf/decimal-precision=16',
          ],
          overrides: src.overrides,
          outputs: [{ path: '/out/model.3mf', exportFormat: '3mf' }],
          timeoutMs: params.timeoutMs,
          supersedeKey: params.supersedeKey,
          supersedeGroupId: retryGroupId,
          requestKey: params.requestKey,
          rpcRequestId: params.rpcRequestId,
        });

      const [before3mf, after3mf] = await Promise.all([
        renderHighPrecision3mf(params.beforeScad),
        renderHighPrecision3mf(params.afterScad),
      ]);

      if (before3mf.cancelled || before3mf.superseded || after3mf.cancelled || after3mf.superseded) {
        const superseded = Boolean(before3mf.superseded || after3mf.superseded);
        return {
          ok: false,
          cancelled: true,
          superseded,
          error: superseded ? 'Diff superseded by a newer request.' : 'OpenSCAD diff cancelled.',
          computationMode: 'overlay',
          currentMesh,
          headMesh,
          logs: [...before3mf.logs, ...after3mf.logs],
          csgCacheHit: false,
        };
      }

      if (before3mf.ok && before3mf.data && after3mf.ok && after3mf.data) {
        const retryRes = await computeThreeWay3mfMeshDiff(
          pool,
          Buffer.from(before3mf.data).toString('base64'),
          Buffer.from(after3mf.data).toString('base64'),
          headMesh,
          currentMesh,
          {
            backend: params.backend,
            timeoutMs: params.timeoutMs,
            supersedeKey: params.supersedeKey,
            requestKey: params.requestKey,
            rpcRequestId: params.rpcRequestId,
          }
        );
        if (retryRes.cancelled || retryRes.superseded) {
          return {
            ok: false,
            cancelled: true,
            superseded: Boolean(retryRes.superseded),
            error: retryRes.error || 'OpenSCAD diff cancelled.',
            computationMode: 'overlay',
            currentMesh,
            headMesh,
            logs: retryRes.logs,
            csgCacheHit: false,
          };
        }
        if (retryRes.ok && retryRes.computationMode === 'csg3') {
          csgRes = retryRes;
        }
      }
    }

    if (!csgRes.ok) {
      const fallbackStats = computeThreeWayDiffStats({
        currentMesh,
        headMesh,
        computationMode: 'overlay',
        fallbackReason: csgRes.fallbackReason || 'csg_failed',
      });
      return {
        ok: true,
        computationMode: 'overlay',
        fallbackReason: csgRes.fallbackReason || 'csg_failed',
        diffStats: fallbackStats,
        currentMesh,
        headMesh,
        logs: csgRes.logs,
        csgCacheHit: false,
      };
    }

    const diffStats =
      csgRes.diffStats ??
      computeThreeWayDiffStats({
        currentMesh,
        headMesh,
        computationMode: csgRes.computationMode,
        fallbackReason: csgRes.fallbackReason,
      });

    return {
      ok: true,
      timedOut: csgRes.timedOut,
      computationMode: csgRes.computationMode,
      fallbackReason: csgRes.fallbackReason,
      unchangedText: csgRes.computationMode === 'csg3' ? csgRes.unchangedOff : undefined,
      addedText: csgRes.computationMode === 'csg3' ? csgRes.addedOff : undefined,
      removedText: csgRes.computationMode === 'csg3' ? csgRes.removedOff : undefined,
      diffStats,
      currentMesh,
      headMesh,
      logs: csgRes.logs,
      csgCacheHit: csgRes.cacheHit,
    };
  }

  // 2D SVG diff
  if (params.requestedMode === 'overlay') {
    return {
      ok: true,
      computationMode: 'overlay',
      logs: [],
      csgCacheHit: false,
    };
  }

  const svgRes = await computeTwoWaySvgDiff(
    getWasmPool(),
    params.beforeText,
    params.afterText,
    {
      backend: params.backend,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    }
  );

  if (svgRes.cancelled || svgRes.superseded) {
    return {
      ok: false,
      cancelled: true,
      superseded: Boolean(svgRes.superseded),
      error: svgRes.error || 'OpenSCAD 2D diff cancelled.',
      computationMode: 'overlay',
      logs: svgRes.logs,
      csgCacheHit: false,
    };
  }

  if (!svgRes.ok) {
    return {
      ok: true,
      computationMode: 'overlay',
      fallbackReason: svgRes.fallbackReason || 'csg_failed',
      logs: svgRes.logs,
      csgCacheHit: false,
    };
  }

  return {
    ok: true,
    timedOut: svgRes.timedOut,
    computationMode: svgRes.computationMode,
    fallbackReason: svgRes.fallbackReason,
    unchangedText: svgRes.computationMode === 'csg3' ? svgRes.unchangedSvg : undefined,
    addedText: svgRes.computationMode === 'csg3' ? svgRes.addedSvg : undefined,
    removedText: svgRes.computationMode === 'csg3' ? svgRes.removedSvg : undefined,
    logs: svgRes.logs,
    csgCacheHit: svgRes.cacheHit,
  };
}

async function evaluateScadDiff(params: {
  filePath?: string;
  projectId?: string;
  ref?: string;
  beforeCode?: string;
  afterCode?: string;
  displayName?: string;
  backend?: RenderBackend;
  overrides?: Record<string, CustomizerOverrideValue>;
  computationMode?: DiffComputationMode;
  omitLargeMesh?: boolean;
  writeHtmlPreview?: boolean;
  outputHtmlPath?: string;
  requestKey?: string;
  supersedeKey?: string;
  timeoutMs?: number;
  rpcRequestId?: string | number;
}) {
  const start = performance.now();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};
  const requestedRef = params.ref?.trim() || 'HEAD';
  const requestedMode: DiffComputationMode =
    params.computationMode === 'overlay' ? 'overlay' : 'csg3';

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let currentSource = '';
  let headSource = '';
  let currentFiles: WorkspaceFilePayload[] = [];
  let headFiles: WorkspaceFilePayload[] = [];
  let projectId: string | undefined = params.projectId;
  let absEntry: string | undefined;
  let headRef = requestedRef;
  let headDescription: string | undefined;

  try {
    const resolvedFilePath =
      params.filePath ?? (projectId ? authorizedProjects.get(projectId) : undefined);

    if (projectId && !resolvedFilePath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }

    if (resolvedFilePath) {
      const bundle = collectLocalFileBundle(resolvedFilePath);
      absEntry = bundle.absEntry;
      entryFile = bundle.entryFile;
      currentSource = bundle.sourceCode;
      currentFiles = bundle.files;
      displayName = params.displayName || entryFile;
      projectId = registerAuthorizedProject(bundle.absEntry);

      const gitRes = readFileAtGitRefNode(bundle.absEntry, requestedRef);
      if (!gitRes.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `OpenSCAD Diff unavailable: ${gitRes.reason}` }],
          structuredContent: {
            ok: false,
            isDiff: true,
            error: gitRes.reason,
            displayName,
            projectId,
            logs: [{ severity: 'info' as const, message: gitRes.reason }],
            durationMs: Math.round(performance.now() - start),
          },
        };
      }
      headRef = gitRes.ref;
      headSource = gitRes.content;
      headDescription = gitRes.commitSubject ?? `Git ${gitRes.ref} baseline`;
      headFiles = bundle.files.map((f) =>
        f.path === entryFile ? { ...f, content: headSource, encoding: 'utf8' as const } : f
      );
    } else if (typeof params.beforeCode === 'string' && typeof params.afterCode === 'string') {
      headRef = params.ref?.trim() || 'Before';
      headDescription = headRef === 'Before' ? 'Before snippet' : `${headRef} baseline`;
      currentSource = params.afterCode;
      headSource = params.beforeCode;
      currentFiles = [{ path: entryFile, content: currentSource, encoding: 'utf8' }];
      headFiles = [{ path: entryFile, content: headSource, encoding: 'utf8' }];
    } else {
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: 'No OpenSCAD file or before/after snippets provided for visual diff.',
          },
        ],
        structuredContent: {
          ok: true,
          empty: true,
          displayName: 'OpenSCAD Preview',
          logs: [],
          durationMs: 0,
        },
      };
    }

    const pool = getWasmPool();
    const renderGroupId = pool.createSupersedeGroupId();
    if (params.supersedeKey) {
      pool.supersede(params.supersedeKey, renderGroupId);
    }

    const [currentWrapped, headWrapped] = await Promise.all([
      serverRenderOffWith2dFallback({
        files: currentFiles,
        entryFile,
        backend,
        overrides,
        timeoutMs: params.timeoutMs,
        supersedeKey: params.supersedeKey,
        supersedeGroupId: renderGroupId,
        requestKey: params.requestKey,
        rpcRequestId: params.rpcRequestId,
      }),
      serverRenderOffWith2dFallback({
        files: headFiles,
        entryFile,
        backend,
        overrides,
        timeoutMs: params.timeoutMs,
        supersedeKey: params.supersedeKey,
        supersedeGroupId: renderGroupId,
        requestKey: params.requestKey,
        rpcRequestId: params.rpcRequestId,
      }),
    ]);

    const currentRender = currentWrapped.result;
    const headRender = headWrapped.result;

    if (!currentRender.ok || !currentRender.data) {
      const errText =
        currentRender.error ||
        currentRender.logs.find((l) => l.severity === 'error')?.message ||
        'Working tree OpenSCAD model failed to produce geometry.';
      return {
        isError: !currentRender.cancelled,
        content: [
          {
            type: 'text',
            text: currentRender.cancelled
              ? `OpenSCAD diff cancelled: ${errText}`
              : `OpenSCAD diff failed (Working tree): ${errText}`,
          },
        ],
        structuredContent: {
          ok: false,
          isDiff: true,
          cancelled: Boolean(currentRender.cancelled),
          superseded: Boolean(currentRender.superseded),
          timedOut: Boolean(currentRender.timedOut),
          error: errText,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: currentRender.logs,
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    if (!headRender.ok || !headRender.data) {
      const errText =
        headRender.error ||
        headRender.logs.find((l) => l.severity === 'error')?.message ||
        `Git ${headRef} OpenSCAD model failed to produce geometry.`;
      return {
        isError: !headRender.cancelled,
        content: [
          {
            type: 'text',
            text: headRender.cancelled
              ? `OpenSCAD diff cancelled: ${errText}`
              : `OpenSCAD diff failed (${headRef}): ${errText}`,
          },
        ],
        structuredContent: {
          ok: false,
          isDiff: true,
          cancelled: Boolean(headRender.cancelled),
          superseded: Boolean(headRender.superseded),
          timedOut: Boolean(headRender.timedOut),
          error: errText,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: [...currentRender.logs, ...headRender.logs],
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    if (currentWrapped.mode !== headWrapped.mode) {
      const errText = 'Cannot diff a 3D model against a 2D model.';
      return {
        isError: true,
        content: [{ type: 'text', text: `OpenSCAD diff unavailable: ${errText}` }],
        structuredContent: {
          ok: false,
          isDiff: true,
          error: errText,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: [{ severity: 'error' as const, message: errText }],
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    const diffMode: '3d' | '2d' = currentWrapped.mode;
    const diffFormat: 'off' | 'svg' = currentWrapped.format;
    const currentText = Buffer.from(currentRender.data).toString('utf8');
    const headText = Buffer.from(headRender.data).toString('utf8');

    const diffComp = await serverExecuteDiffComputation({
      mode: diffMode,
      requestedMode,
      beforeText: headText,
      afterText: currentText,
      beforeScad: { files: headFiles, entryFile, overrides },
      afterScad: { files: currentFiles, entryFile, overrides },
      backend,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });

    const durationMs = Math.round(performance.now() - start);
    if (!diffComp.ok) {
      return {
        isError: !diffComp.cancelled,
        content: [{ type: 'text', text: diffComp.error || 'OpenSCAD diff cancelled.' }],
        structuredContent: {
          ok: false,
          isDiff: true,
          cancelled: Boolean(diffComp.cancelled),
          superseded: Boolean(diffComp.superseded),
          timedOut: Boolean(diffComp.timedOut),
          error: diffComp.error,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: [...currentRender.logs, ...headRender.logs, ...diffComp.logs],
          durationMs,
        },
      };
    }

    const combinedLogs = [...currentRender.logs, ...headRender.logs, ...diffComp.logs];
    const parameters = parseCustomizerParameters(currentSource);
    const budget = serverApplyDiffInlineBudget({
      mode: diffMode,
      format: diffFormat,
      computationMode: diffComp.computationMode,
      omitLargeMesh: Boolean(params.omitLargeMesh),
      afterText: currentText,
      beforeText: headText,
      unchangedText: diffComp.unchangedText,
      addedText: diffComp.addedText,
      removedText: diffComp.removedText,
    });

    // Attach read-only timeline metadata if this model already has recorded iterations
    const modelIdentity = computeModelKey({ filePath: absEntry, displayName });
    let readOnlyTimeline: TimelineMetadata | undefined;
    let toDescription: string | undefined;
    try {
      const existingIters = getIterationStore().listIterations(modelIdentity.modelKey);
      if (existingIters.length > 0) {
        readOnlyTimeline = serverBuildTimelineMetadata({
          modelKey: modelIdentity.modelKey,
          isInline: modelIdentity.isInline,
          absFilePath: absEntry,
          displayName,
          activeIterationId: existingIters[existingIters.length - 1].id,
          recordedIterations: existingIters,
        });
        for (let i = existingIters.length - 1; i >= 0; i--) {
          if (existingIters[i].depsSha256 === currentRender.depsSha256 && existingIters[i].description) {
            toDescription = existingIters[i].description;
            break;
          }
        }
      }
    } catch {
      // Ignore read-only timeline lookup errors
    }

    if (!toDescription) {
      toDescription =
        currentSource === headSource && Object.keys(overrides).length === 0
          ? 'No source changes from baseline'
          : generateFallbackIterationDescription({
              trigger: 'llm',
              status: 'ok',
              displayName,
              currentSourceCode: currentSource,
              previousSourceCode: headSource,
              overrides,
              isInitial: false,
            });
    }

    const allCached =
      currentRender.cacheHit &&
      headRender.cacheHit &&
      (diffComp.computationMode === 'overlay' || diffComp.csgCacheHit);

    let summary: string;
    if (diffMode === '3d' && diffComp.diffStats) {
      const [cx, cy, cz] = diffComp.diffStats.currentSize;
      const [dx, dy, dz] = diffComp.diffStats.deltaSize;
      if (diffComp.computationMode === 'csg3') {
        const volStr =
          typeof diffComp.diffStats.netVolumeDeltaMm3 === 'number'
            ? `, Δvol ${formatSignedDelta(diffComp.diffStats.netVolumeDeltaMm3, 1)} mm³`
            : '';
        summary =
          `Visual 3D CSG Diff for ${displayName} vs ${headRef} (${durationMs} ms${allCached ? ', cached' : ''}) — ` +
          `Working: ${cx.toFixed(1)} × ${cy.toFixed(1)} × ${cz.toFixed(1)} mm (${diffComp.diffStats.currentTriangles.toLocaleString()} tris), ` +
          `+added ${diffComp.diffStats.addedTriangles ?? 0} / -removed ${diffComp.diffStats.removedTriangles ?? 0} / =unchanged ${diffComp.diffStats.unchangedTriangles ?? 0} tris${volStr}, ` +
          `Δsize (${formatSignedDelta(dx)}, ${formatSignedDelta(dy)}, ${formatSignedDelta(dz)}) mm.`;
      } else {
        const fbNote = diffComp.fallbackReason
          ? ` [Overlay fallback: ${diffComp.fallbackReason}]`
          : ' [Overlay]';
        summary =
          `Visual 3D Diff${fbNote} for ${displayName} vs ${headRef} (${durationMs} ms${allCached ? ', cached' : ''}) — ` +
          `Working: ${cx.toFixed(1)} × ${cy.toFixed(1)} × ${cz.toFixed(1)} mm (${diffComp.diffStats.currentTriangles.toLocaleString()} tris), ` +
          `Δsize (${formatSignedDelta(dx)}, ${formatSignedDelta(dy)}, ${formatSignedDelta(dz)}) mm, ` +
          `Δtris ${formatSignedDelta(diffComp.diffStats.deltaTriangles, 0)}. ` +
          `Green = Working, Red = ${headRef}.`;
      }
    } else {
      summary = `Visual 2D SVG Diff (${diffComp.computationMode}) for ${displayName} vs ${headRef} (${durationMs} ms).`;
    }

    const payload: ThreeWayDiffPayload = {
      ok: true,
      isDiff: true,
      headRef,
      ...(headDescription ? { fromDescription: headDescription } : {}),
      ...(toDescription ? { toDescription } : {}),
      mode: diffMode,
      format: diffFormat,
      computationMode: diffComp.computationMode,
      ...(diffComp.fallbackReason ? { fallbackReason: diffComp.fallbackReason } : {}),
      displayName,
      ...(readOnlyTimeline ? { modelKey: modelIdentity.modelKey } : {}),
      sourceCode: currentSource,
      projectId,
      parameters,
      overrides,
      ...(diffComp.diffStats ? { bounds: diffComp.diffStats.combinedBounds } : {}),
      ...(diffComp.diffStats ? { triangleCount: diffComp.diffStats.currentTriangles } : {}),
      ...(diffComp.diffStats ? { diffStats: diffComp.diffStats } : {}),
      logs: serverWithRuntimeLogs(combinedLogs),
      durationMs,
      cacheHit: allCached,
      headCacheHit: headRender.cacheHit,
      depsSha256: currentRender.depsSha256,
      headDepsSha256: headRender.depsSha256,
      ...(diffComp.timedOut ? { timedOut: true } : {}),
      ...budget,
      ...(readOnlyTimeline ? { timeline: readOnlyTimeline } : {}),
    };

    const structuredContent: Record<string, unknown> = { ...payload };

    if (params.writeHtmlPreview || params.outputHtmlPath) {
      try {
        let standaloneTimeline: StandaloneTimelineEntry[] | undefined;
        let htmlTimeline: TimelineMetadata | undefined = readOnlyTimeline;
        if (readOnlyTimeline) {
          standaloneTimeline = serverBuildStandaloneTimeline({
            modelKey: modelIdentity.modelKey,
            timeline: readOnlyTimeline,
            activeIds: readOnlyTimeline.activeIterationId
              ? ['git_head', readOnlyTimeline.activeIterationId]
              : ['git_head'],
            inlineMeshes: { git_head: headText },
            inlineSources: { git_head: headSource },
          });
          htmlTimeline = {
            ...readOnlyTimeline,
            standaloneEntries: standaloneTimeline,
          };
        }

        const previewHtmlPath = writeStandalonePreviewHtml(
          {
            ...structuredContent,
            dataText: currentText,
            headDataText: headText,
            ...(diffComp.computationMode === 'csg3'
              ? {
                  unchangedDataText: diffComp.unchangedText ?? '',
                  addedDataText: diffComp.addedText ?? '',
                  removedDataText: diffComp.removedText ?? '',
                }
              : {}),
            meshDeferred: false,
            deferredMeshId: undefined,
            headMeshDeferred: false,
            deferredHeadMeshId: undefined,
            unchangedMeshDeferred: false,
            deferredUnchangedMeshId: undefined,
            addedMeshDeferred: false,
            deferredAddedMeshId: undefined,
            removedMeshDeferred: false,
            deferredRemovedMeshId: undefined,
            ...(htmlTimeline ? { timeline: htmlTimeline } : {}),
            ...(standaloneTimeline ? { standaloneTimeline } : {}),
          },
          `${displayName}.diff`,
          params.outputHtmlPath,
          absEntry ? dirname(absEntry) : undefined
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive diff preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        summary += `\n(Warning: could not write standalone HTML diff preview: ${msg})`;
      }
    }

    return {
      isError: false,
      content: [{ type: 'text', text: summary }],
      structuredContent,
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const errText = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `OpenSCAD diff error (${durationMs} ms, ${NODE_RUNTIME_INFO.label}): ${errText}` }],
      structuredContent: {
        ok: false,
        isDiff: true,
        error: errText,
        runtime: NODE_RUNTIME_INFO.label,
        displayName,
        projectId,
        logs: serverWithRuntimeLogs([{ severity: 'error' as const, message: errText }]),
        durationMs,
      },
    };
  }
}

interface ResolvedDiffOperand {
  ok: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  timedOut?: boolean;
  error?: string;
  status: 'ok' | 'error';
  iterationId: string;
  index: number;
  label: string;
  description?: string;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  displayName: string;
  sourceCode: string;
  parameters: CustomizerParameter[];
  overrides: Record<string, CustomizerOverrideValue>;
  bounds?: BoundingBox;
  triangleCount?: number;
  logs: LogEntry[];
  errorSummary?: string;
  depsSha256: string;
  dataText?: string;
  files?: WorkspaceFilePayload[];
  entryFile?: string;
  hasCachedMesh: boolean;
  cacheHit: boolean;
  persisted: boolean;
}

async function serverLoadIterationOperand(params: {
  modelKey: string;
  iterationId: string;
  absEntry?: string;
  ref?: string;
  backend: RenderBackend;
  timeoutMs?: number;
  supersedeKey?: string;
  supersedeGroupId?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<ResolvedDiffOperand> {
  if (params.iterationId === 'git_head') {
    if (!params.absEntry) {
      throw new Error('Git HEAD baseline is only available for Git-tracked workspace .scad files.');
    }
    const gitRes = readFileAtGitRefNode(params.absEntry, params.ref ?? 'HEAD');
    if (!gitRes.ok) {
      throw new Error(gitRes.reason);
    }

    let entryFile = basename(params.absEntry) || 'main.scad';
    let headFiles: WorkspaceFilePayload[];
    try {
      const bundle = collectLocalFileBundle(params.absEntry);
      entryFile = bundle.entryFile;
      headFiles = bundle.files.map((f) =>
        f.path === entryFile ? { ...f, content: gitRes.content, encoding: 'utf8' as const } : f
      );
    } catch {
      headFiles = [{ path: entryFile, content: gitRes.content, encoding: 'utf8' }];
    }

    const rendered = await serverRenderOffWith2dFallback({
      files: headFiles,
      entryFile,
      backend: params.backend,
      overrides: {},
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      supersedeGroupId: params.supersedeGroupId,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });

    const parameters = parseCustomizerParameters(gitRes.content);
    const label = gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref;
    const headDescription = gitRes.commitSubject ?? `Git ${label} baseline`;

    if (!rendered.result.ok || !rendered.result.data) {
      const errText =
        rendered.result.error ||
        rendered.result.logs.find((l) => l.severity === 'error')?.message ||
        `Git ${label} model failed to render.`;
      return {
        ok: false,
        cancelled: rendered.result.cancelled,
        superseded: rendered.result.superseded,
        timedOut: rendered.result.timedOut,
        error: errText,
        status: 'error',
        iterationId: 'git_head',
        index: 0,
        label,
        description: headDescription,
        mode: rendered.mode,
        format: rendered.format,
        displayName: entryFile,
        sourceCode: gitRes.content,
        parameters,
        overrides: {},
        logs: rendered.result.logs,
        errorSummary: errText,
        depsSha256: rendered.result.depsSha256,
        hasCachedMesh: false,
        cacheHit: false,
        persisted: false,
      };
    }

    const dataText = Buffer.from(rendered.result.data).toString('utf8');
    let bounds: BoundingBox | undefined;
    let triangleCount: number | undefined;
    if (rendered.format === 'off') {
      const parsed = parseOffMesh(dataText);
      bounds = parsed.bounds;
      triangleCount = parsed.triangleCount;
    }

    return {
      ok: true,
      status: 'ok',
      iterationId: 'git_head',
      index: 0,
      label,
      description: headDescription,
      mode: rendered.mode,
      format: rendered.format,
      displayName: entryFile,
      sourceCode: gitRes.content,
      parameters,
      overrides: {},
      bounds,
      triangleCount,
      logs: rendered.result.logs,
      depsSha256: rendered.result.depsSha256,
      dataText,
      files: headFiles,
      entryFile,
      hasCachedMesh: false,
      cacheHit: rendered.result.cacheHit,
      persisted: false,
    };
  }

  const store = getIterationStore();
  const loaded = store.getIteration(params.modelKey, params.iterationId);
  if (!loaded) {
    throw new Error(`Iteration "${params.iterationId}" not found for model "${params.modelKey}".`);
  }

  if (loaded.summary.status === 'error') {
    return {
      ok: true,
      status: 'error',
      iterationId: loaded.summary.id,
      index: loaded.summary.index,
      label: loaded.summary.label,
      description: loaded.summary.description,
      mode: loaded.summary.mode,
      format: loaded.format,
      displayName: loaded.summary.displayName,
      sourceCode: loaded.sourceCode,
      parameters: loaded.parameters,
      overrides: loaded.overrides,
      logs: loaded.logs,
      errorSummary: loaded.summary.errorSummary,
      depsSha256: loaded.summary.depsSha256,
      hasCachedMesh: false,
      cacheHit: true,
      persisted: true,
    };
  }

  if (!loaded.needsRerender && loaded.dataText !== undefined) {
    return {
      ok: true,
      status: 'ok',
      iterationId: loaded.summary.id,
      index: loaded.summary.index,
      label: loaded.summary.label,
      description: loaded.summary.description,
      mode: loaded.summary.mode,
      format: loaded.format,
      displayName: loaded.summary.displayName,
      sourceCode: loaded.sourceCode,
      parameters: loaded.parameters,
      overrides: loaded.overrides,
      bounds: loaded.summary.bounds,
      triangleCount: loaded.summary.triangleCount,
      logs: loaded.logs,
      depsSha256: loaded.summary.depsSha256,
      dataText: loaded.dataText,
      files: loaded.files,
      entryFile: loaded.entryFile,
      hasCachedMesh: true,
      cacheHit: true,
      persisted: true,
    };
  }

  // Mesh was FIFO-evicted from disk -> transparently re-render from stored .scad bundle
  const rendered = await serverRenderOffWith2dFallback({
    files: loaded.files,
    entryFile: loaded.entryFile,
    backend: loaded.backend,
    overrides: loaded.overrides,
    timeoutMs: params.timeoutMs,
    supersedeKey: params.supersedeKey,
    supersedeGroupId: params.supersedeGroupId,
    requestKey: params.requestKey,
    rpcRequestId: params.rpcRequestId,
  });

  if (!rendered.result.ok || !rendered.result.data) {
    const errText =
      rendered.result.error ||
      rendered.result.logs.find((l) => l.severity === 'error')?.message ||
      `Failed to re-render evicted iteration ${loaded.summary.label}.`;
    return {
      ok: false,
      cancelled: rendered.result.cancelled,
      superseded: rendered.result.superseded,
      timedOut: rendered.result.timedOut,
      error: errText,
      status: 'error',
      iterationId: loaded.summary.id,
      index: loaded.summary.index,
      label: loaded.summary.label,
      description: loaded.summary.description,
      mode: rendered.mode,
      format: rendered.format,
      displayName: loaded.summary.displayName,
      sourceCode: loaded.sourceCode,
      parameters: loaded.parameters,
      overrides: loaded.overrides,
      logs: rendered.result.logs,
      errorSummary: errText,
      depsSha256: loaded.summary.depsSha256,
      hasCachedMesh: false,
      cacheHit: false,
      persisted: true,
    };
  }

  const dataText = Buffer.from(rendered.result.data).toString('utf8');
  let bounds: BoundingBox | undefined = loaded.summary.bounds;
  let triangleCount: number | undefined = loaded.summary.triangleCount;
  if (rendered.format === 'off') {
    const parsed = parseOffMesh(dataText);
    bounds = parsed.bounds;
    triangleCount = parsed.triangleCount;
  }

  store.cacheIterationMesh(params.modelKey, loaded.summary.id, {
    mode: rendered.mode,
    format: rendered.format,
    dataText,
    bounds,
    triangleCount,
  });

  return {
    ok: true,
    status: 'ok',
    iterationId: loaded.summary.id,
    index: loaded.summary.index,
    label: loaded.summary.label,
    description: loaded.summary.description,
    mode: rendered.mode,
    format: rendered.format,
    displayName: loaded.summary.displayName,
    sourceCode: loaded.sourceCode,
    parameters: loaded.parameters,
    overrides: loaded.overrides,
    bounds,
    triangleCount,
    logs: rendered.result.logs,
    depsSha256: loaded.summary.depsSha256,
    dataText,
    files: loaded.files,
    entryFile: loaded.entryFile,
    hasCachedMesh: true,
    cacheHit: rendered.result.cacheHit,
    persisted: true,
  };
}

const TOOLS = [
  {
    name: 'preview_openscad',
    description:
      'Render an OpenSCAD (.scad) file or inline code snippet using OpenSCAD WASM (Manifold backend), record the iteration in the per-model timeline, and display an interactive 3D/2D preview in the Antigravity side panel (or generate a standalone HTML preview with embedded timeline in non-UI CLI clients).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to a .scad file in the workspace to render.',
        },
        code: {
          type: 'string',
          description: 'Inline OpenSCAD source code to render (used when filePath is omitted).',
        },
        displayName: {
          type: 'string',
          description: 'Optional display title for inline snippets.',
        },
        changeDescription: {
          type: 'string',
          maxLength: 200,
          description:
            'Brief summary (200 chars max) of what changed in this revision; displayed in the Design History & Diff panel. If omitted, a compact fallback summary is auto-generated.',
        },
        backend: {
          type: 'string',
          enum: ['manifold', 'cgal'],
          default: 'manifold',
          description: 'OpenSCAD geometry backend.',
        },
        overrides: {
          type: 'object',
          description: 'Optional Customizer parameter overrides passed as -D key=value.',
        },
        outputHtmlPath: {
          type: 'string',
          description:
            'Optional path to write a self-contained interactive HTML 3D/2D preview file. Automatically written to a temporary directory in non-UI clients (such as Antigravity CLI).',
        },
        timeoutMs: {
          type: 'number',
          description:
            'Optional render timeout override in milliseconds (defaults to OPENSCAD_RENDER_TIMEOUT_MS or 30000).',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'OpenSCAD Preview',
          },
        ],
      },
    },
  },
  {
    name: 'diff_openscad',
    description:
      'Render a visual 3-way CSG / 2D SVG geometry diff (unchanged neutral slate, added green, removed ghost red; automatic 2-mesh overlay fallback on non-manifold meshes) comparing a working-tree .scad file against a Git ref (default: HEAD) or comparing inline beforeCode and afterCode snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to a tracked .scad file in a Git repository to diff against ref.',
        },
        ref: {
          type: 'string',
          default: 'HEAD',
          description: 'Git ref to compare against (e.g., HEAD, HEAD~1, main).',
        },
        beforeCode: {
          type: 'string',
          description: 'Inline OpenSCAD source for the Before model (used when filePath is omitted).',
        },
        afterCode: {
          type: 'string',
          description: 'Inline OpenSCAD source for the After/Working model (used when filePath is omitted).',
        },
        projectId: {
          type: 'string',
          description: 'Opaque project ID supplied by the MCP App viewer when clicking Diff HEAD.',
        },
        displayName: {
          type: 'string',
          description: 'Optional display title.',
        },
        backend: {
          type: 'string',
          enum: ['manifold', 'cgal'],
          default: 'manifold',
          description: 'OpenSCAD geometry backend.',
        },
        overrides: {
          type: 'object',
          description: 'Optional Customizer parameter overrides passed as -D key=value.',
        },
        computationMode: {
          type: 'string',
          enum: ['csg3', 'overlay'],
          default: 'csg3',
          description:
            'Diff computation mode (default csg3 for exact 3-way Manifold CSG / 2D SVG diff with automatic overlay fallback).',
        },
        outputHtmlPath: {
          type: 'string',
          description:
            'Optional path to write a self-contained interactive HTML 3D diff preview file.',
        },
        requestKey: {
          type: 'string',
          description: 'Optional request identifier for targeted cancellation.',
        },
        supersedeKey: {
          type: 'string',
          description: 'Optional key to supersede older in-flight diff requests.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Optional render timeout override in milliseconds.',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'OpenSCAD 3D Diff',
          },
        ],
      },
    },
  },
  {
    name: 'view_scad_file',
    description:
      '[Internal MCP App viewer helper — agents should call preview_openscad] Custom Antigravity file viewer for .scad files.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            resourceUri: { type: 'string' },
          },
          required: ['name', 'resourceUri'],
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
        visibility: ['app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'file',
            title: 'OpenSCAD 3D Viewer',
            extensions: ['.scad'],
          },
        ],
      },
    },
  },
  {
    name: 'render_scad',
    description:
      '[Internal MCP App viewer helper — agents should call preview_openscad] App-only consolidated helper tool for rendering, cancelling renders, saving annotated PNG snapshots, and managing persisted per-model iteration timelines, diffs, pins, and restore operations from the MCP App viewer.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'render',
            'cancel',
            'save_snapshot',
            'list_iterations',
            'get_iteration',
            'diff_iterations',
            'clear_iterations',
            'restore_iteration',
            'save_pins',
            'get_iteration_diff_context',
          ],
          default: 'render',
          description: 'Viewer operation to execute.',
        },
        code: { type: 'string' },
        projectId: { type: 'string' },
        displayName: { type: 'string' },
        changeDescription: {
          type: 'string',
          maxLength: 200,
          description:
            'Optional brief summary (200 chars max) of this revision when recordTrigger is set.',
        },
        backend: { type: 'string', enum: ['manifold', 'cgal'] },
        overrides: { type: 'object' },
        exportFormat: { type: 'string', enum: ['off', 'stl', '3mf', 'svg'] },
        deferredMeshId: { type: 'string' },
        pngBase64: {
          type: 'string',
          description: 'Base64-encoded PNG image (<= 1 MiB) when action is save_snapshot.',
        },
        requestKey: { type: 'string' },
        supersedeKey: { type: 'string' },
        timeoutMs: { type: 'number' },
        recordTrigger: {
          type: 'string',
          enum: ['manual', 'customizer_save'],
          description:
            'Records this render into the model iteration timeline (manual Render click or Customizer Save). Omit for live slider drags and view_scad_file.',
        },
        iterationLabel: {
          type: 'string',
          description:
            'Optional iteration or diff range label (e.g. "v2", "v3-v8") for snapshot filename tagging when action is save_snapshot.',
        },
        modelKey: {
          type: 'string',
          description: '64-hex SHA-256 model timeline identifier.',
        },
        iterationId: {
          type: 'string',
          description:
            'Iteration identifier (e.g. "iter_0001_..." or "git_head") for get_iteration or restore_iteration.',
        },
        fromIterationId: {
          type: 'string',
          description: 'Baseline iteration identifier (or "git_head") for diff_iterations.',
        },
        toIterationId: {
          type: 'string',
          description: 'Target iteration identifier (or "git_head") for diff_iterations.',
        },
        mode: {
          type: 'string',
          enum: ['overlay', 'csg3'],
          default: 'csg3',
          description:
            'Diff mode for diff_iterations ("overlay" for instant drag preview, "csg3" for exact 3-way CSG / 2D SVG diff).',
        },
        ref: {
          type: 'string',
          default: 'HEAD',
          description: 'Optional Git ref when resolving git_head baseline.',
        },
        expectedCurrentDepsSha256: {
          type: 'string',
          description: 'Expected current depsSha256 for disk drift guard during restore_iteration.',
        },
        force: {
          type: 'boolean',
          description:
            'Bypass drift guard during restore_iteration after explicit user confirmation.',
        },
        pins: {
          type: 'array',
          description: 'Unified cross-iteration SpatialPin[] list to persist when action is save_pins.',
        },
        iterationIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Historical iteration IDs to diff against targetIterationId when action is get_iteration_diff_context.',
        },
        targetIterationId: {
          type: 'string',
          description:
            'Optional target iteration ID for get_iteration_diff_context (defaults to latest recorded iteration).',
        },
        maxChars: {
          type: 'number',
          description: 'Optional per-diff character budget for get_iteration_diff_context.',
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendToolError(id: string | number, message: string): void {
  sendJsonRpc({
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: {
        ok: false,
        error: message,
      },
    },
  });
}

async function handleRenderScadAction(
  id: string | number,
  args: Record<string, unknown>
): Promise<boolean> {
  if (args.filePath !== undefined) {
    sendToolError(
      id,
      'Raw filePath arguments are not allowed on render_scad; pass an authorized projectId instead.'
    );
    return true;
  }

  const action = typeof args.action === 'string' ? args.action : undefined;

  if (action === 'cancel') {
    const reqKey = typeof args.requestKey === 'string' ? args.requestKey : undefined;
    const cancelledCount = wasmPool ? wasmPool.cancel(reqKey) : 0;
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        isError: false,
        content: [
          {
            type: 'text',
            text:
              cancelledCount > 0
                ? 'Cancelled active OpenSCAD render.'
                : 'No active OpenSCAD render to cancel.',
          },
        ],
        structuredContent: {
          ok: true,
          cancelled: cancelledCount > 0,
          cancelledCount,
        },
      },
    });
    return true;
  }

  if (action === 'save_snapshot') {
    try {
      if (typeof args.pngBase64 !== 'string') {
        throw new Error('Missing required pngBase64 string for save_snapshot.');
      }
      const projPath =
        typeof args.projectId === 'string' ? authorizedProjects.get(args.projectId) : undefined;
      const snapDisplayName =
        typeof args.displayName === 'string' && args.displayName.trim()
          ? args.displayName.trim()
          : projPath
            ? basename(projPath)
            : 'model.scad';

      const saved = saveSnapshotPng({
        pngBase64: args.pngBase64,
        displayName: snapDisplayName,
        iterationLabel:
          typeof args.iterationLabel === 'string' ? args.iterationLabel : undefined,
      });
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: `Saved annotated PNG snapshot (${saved.width}×${saved.height}, ${saved.bytes} bytes): ${saved.path}`,
            },
          ],
          structuredContent: {
            ok: true,
            snapshotPath: saved.path,
            width: saved.width,
            height: saved.height,
            bytes: saved.bytes,
            prunedCount: saved.prunedCount,
          },
        },
      });
    } catch (snapErr) {
      const errMsg = snapErr instanceof Error ? snapErr.message : String(snapErr);
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Failed to save snapshot: ${errMsg}` }],
          structuredContent: {
            ok: false,
            error: errMsg,
          },
        },
      });
    }
    return true;
  }

  if (action === 'list_iterations') {
    try {
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      const rawModelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const rawDisplayName = typeof args.displayName === 'string' ? args.displayName : undefined;
      const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';

      let modelKey = '';
      let absEntry: string | undefined;
      let isInline = true;
      let displayName = rawDisplayName?.trim() || 'model.scad';

      if (projectId) {
        absEntry = serverResolveAuthorizedFileForModel(rawModelKey, projectId);
        const identity = computeModelKey({ filePath: absEntry, displayName: rawDisplayName });
        modelKey = identity.modelKey;
        isInline = false;
        displayName = identity.displayName;
      } else if (rawModelKey) {
        if (!isValidModelKey(rawModelKey)) {
          throw new Error(`Invalid modelKey: "${rawModelKey}"`);
        }
        modelKey = rawModelKey;
        absEntry = serverResolveAuthorizedFileForModel(modelKey);
        const info = getIterationStore().getModelInfo(modelKey);
        isInline = info ? info.isInline : !absEntry;
        displayName = rawDisplayName?.trim() || info?.displayName || 'model.scad';
      } else {
        const matched = rawDisplayName
          ? getIterationStore().findModelByDisplayName(
              rawDisplayName,
              typeof args.code === 'string' ? args.code : undefined
            )
          : null;
        if (matched) {
          modelKey = matched.modelKey;
          isInline = matched.isInline;
          displayName = matched.displayName || rawDisplayName?.trim() || 'model.scad';
          absEntry = serverResolveAuthorizedFileForModel(modelKey);
        } else {
          const identity = computeModelKey({ displayName: rawDisplayName });
          modelKey = identity.modelKey;
          isInline = true;
          displayName = identity.displayName;
        }
      }

      const timeline = serverBuildTimelineMetadata({
        modelKey,
        isInline,
        absFilePath: absEntry,
        displayName,
        ref,
      });

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: `Listed ${timeline.iterations.length} iteration(s) for ${displayName}.`,
            },
          ],
          structuredContent: {
            ok: true,
            modelKey: timeline.modelKey,
            hasGitHead: timeline.hasGitHead,
            isInline: Boolean(timeline.isInline),
            iterations: timeline.iterations,
            persistedPins: timeline.persistedPins ?? [],
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'get_iteration') {
    const start = performance.now();
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const iterationId = typeof args.iterationId === 'string' ? args.iterationId.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';
      const backend: RenderBackend = args.backend === 'cgal' ? 'cgal' : 'manifold';
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
      const requestKey = typeof args.requestKey === 'string' ? args.requestKey : undefined;
      const supersedeKey = typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined;

      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (!serverIsValidIterationId(iterationId)) {
        throw new Error(`Invalid iterationId: "${iterationId}"`);
      }

      const absEntry = serverResolveAuthorizedFileForModel(modelKey, projectId);
      const resolvedProjectId =
        projectId ?? (absEntry ? registerAuthorizedProject(absEntry) : undefined);

      const loaded = await serverLoadIterationOperand({
        modelKey,
        iterationId,
        absEntry,
        ref,
        backend,
        timeoutMs,
        supersedeKey,
        requestKey,
        rpcRequestId: id,
      });

      const durationMs = Math.round(performance.now() - start);
      if (!loaded.ok) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: !loaded.cancelled,
            content: [{ type: 'text', text: loaded.error || 'Failed to load iteration.' }],
            structuredContent: {
              ok: false,
              modelKey,
              iterationId,
              cancelled: Boolean(loaded.cancelled),
              superseded: Boolean(loaded.superseded),
              timedOut: Boolean(loaded.timedOut),
              error: loaded.error,
              logs: loaded.logs,
              durationMs,
            },
          },
        });
        return true;
      }

      if (loaded.status === 'error') {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: false,
            content: [
              {
                type: 'text',
                text: `Loaded error iteration ${loaded.label}: ${loaded.errorSummary ?? 'Render error'}`,
              },
            ],
            structuredContent: {
              ok: true,
              modelKey,
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              iterationId: loaded.iterationId,
              index: loaded.index,
              label: loaded.label,
              ...(loaded.description ? { description: loaded.description } : {}),
              status: 'error',
              mode: loaded.mode,
              format: loaded.format,
              displayName: loaded.displayName,
              sourceCode: loaded.sourceCode,
              parameters: loaded.parameters,
              overrides: loaded.overrides,
              logs: loaded.logs,
              errorSummary: loaded.errorSummary,
              depsSha256: loaded.depsSha256,
              hasCachedMesh: false,
              cacheHit: loaded.cacheHit,
              meshDeferred: false,
              durationMs,
            },
          },
        });
        return true;
      }

      let dataText: string | undefined = loaded.dataText;
      let meshDeferred = false;
      let deferredMeshId: string | undefined;
      if (dataText !== undefined && Buffer.byteLength(dataText, 'utf8') > MAX_INLINE_MESH_BYTES) {
        const key = loaded.persisted
          ? `iter:${modelKey}:${loaded.iterationId}`
          : serverMakeDiffDeferredKey(dataText, 'git_head');
        deferredMeshId = cacheDeferredAsset(
          { mode: loaded.mode, format: loaded.format, dataText },
          key
        );
        dataText = undefined;
        meshDeferred = true;
      }

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: `Loaded iteration ${loaded.label} (${loaded.displayName}).` }],
          structuredContent: {
            ok: true,
            modelKey,
            ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
            iterationId: loaded.iterationId,
            index: loaded.index,
            label: loaded.label,
            ...(loaded.description ? { description: loaded.description } : {}),
            status: 'ok',
            mode: loaded.mode,
            format: loaded.format,
            displayName: loaded.displayName,
            sourceCode: loaded.sourceCode,
            parameters: loaded.parameters,
            overrides: loaded.overrides,
            ...(loaded.bounds ? { bounds: loaded.bounds } : {}),
            ...(loaded.triangleCount !== undefined ? { triangleCount: loaded.triangleCount } : {}),
            logs: loaded.logs,
            depsSha256: loaded.depsSha256,
            hasCachedMesh: loaded.hasCachedMesh,
            cacheHit: loaded.cacheHit,
            durationMs,
            dataText,
            meshDeferred,
            deferredMeshId,
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'diff_iterations') {
    const start = performance.now();
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const fromIterationId =
        typeof args.fromIterationId === 'string' ? args.fromIterationId.trim() : '';
      const toIterationId =
        typeof args.toIterationId === 'string' ? args.toIterationId.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';
      const requestedMode: DiffComputationMode = args.mode === 'overlay' ? 'overlay' : 'csg3';
      const backend: RenderBackend = args.backend === 'cgal' ? 'cgal' : 'manifold';
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
      const requestKey = typeof args.requestKey === 'string' ? args.requestKey : undefined;
      const supersedeKey = typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined;

      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (!serverIsValidIterationId(fromIterationId)) {
        throw new Error(`Invalid fromIterationId: "${fromIterationId}"`);
      }
      if (!serverIsValidIterationId(toIterationId)) {
        throw new Error(`Invalid toIterationId: "${toIterationId}"`);
      }
      if (fromIterationId === toIterationId) {
        throw new Error('Cannot diff an iteration against itself.');
      }

      const absEntry = serverResolveAuthorizedFileForModel(modelKey, projectId);
      const resolvedProjectId =
        projectId ?? (absEntry ? registerAuthorizedProject(absEntry) : undefined);

      const pool = getWasmPool();
      const loadGroupId = pool.createSupersedeGroupId();
      if (supersedeKey) {
        pool.supersede(supersedeKey, loadGroupId);
      }

      const [fromOp, toOp] = await Promise.all([
        serverLoadIterationOperand({
          modelKey,
          iterationId: fromIterationId,
          absEntry,
          ref,
          backend,
          timeoutMs,
          supersedeKey,
          supersedeGroupId: loadGroupId,
          requestKey,
          rpcRequestId: id,
        }),
        serverLoadIterationOperand({
          modelKey,
          iterationId: toIterationId,
          absEntry,
          ref,
          backend,
          timeoutMs,
          supersedeKey,
          supersedeGroupId: loadGroupId,
          requestKey,
          rpcRequestId: id,
        }),
      ]);

      if (!fromOp.ok || !toOp.ok) {
        const failed = !fromOp.ok ? fromOp : toOp;
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: !failed.cancelled,
            content: [{ type: 'text', text: failed.error || 'Failed to load diff operand.' }],
            structuredContent: {
              ok: false,
              isDiff: true,
              modelKey,
              fromIterationId,
              toIterationId,
              cancelled: Boolean(failed.cancelled),
              superseded: Boolean(failed.superseded),
              timedOut: Boolean(failed.timedOut),
              error: failed.error,
              logs: [...fromOp.logs, ...toOp.logs],
              durationMs: Math.round(performance.now() - start),
            },
          },
        });
        return true;
      }

      if (!isDiffableIteration({ status: fromOp.status })) {
        throw new Error(
          `Cannot diff failed error iteration ${fromOp.label} (${fromIterationId}).`
        );
      }
      if (!isDiffableIteration({ status: toOp.status })) {
        throw new Error(`Cannot diff failed error iteration ${toOp.label} (${toIterationId}).`);
      }
      if (fromOp.mode !== toOp.mode) {
        throw new Error(
          `Cannot diff a ${fromOp.mode.toUpperCase()} iteration (${fromOp.label}) against a ${toOp.mode.toUpperCase()} iteration (${toOp.label}).`
        );
      }
      if (fromOp.dataText === undefined || toOp.dataText === undefined) {
        throw new Error('Diff operand geometry is unavailable.');
      }

      const diffComp = await serverExecuteDiffComputation({
        mode: toOp.mode,
        requestedMode,
        beforeText: fromOp.dataText,
        afterText: toOp.dataText,
        ...(fromOp.files && fromOp.entryFile
          ? {
              beforeScad: {
                files: fromOp.files,
                entryFile: fromOp.entryFile,
                overrides: fromOp.overrides,
              },
            }
          : {}),
        ...(toOp.files && toOp.entryFile
          ? {
              afterScad: {
                files: toOp.files,
                entryFile: toOp.entryFile,
                overrides: toOp.overrides,
              },
            }
          : {}),
        backend,
        timeoutMs,
        supersedeKey,
        requestKey,
        rpcRequestId: id,
      });

      const durationMs = Math.round(performance.now() - start);
      if (!diffComp.ok) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: !diffComp.cancelled,
            content: [{ type: 'text', text: diffComp.error || 'Iteration diff cancelled.' }],
            structuredContent: {
              ok: false,
              isDiff: true,
              modelKey,
              fromIterationId,
              toIterationId,
              fromLabel: fromOp.label,
              toLabel: toOp.label,
              cancelled: Boolean(diffComp.cancelled),
              superseded: Boolean(diffComp.superseded),
              timedOut: Boolean(diffComp.timedOut),
              error: diffComp.error,
              logs: [...fromOp.logs, ...toOp.logs, ...diffComp.logs],
              durationMs,
            },
          },
        });
        return true;
      }

      const budget = serverApplyDiffInlineBudget({
        mode: toOp.mode,
        format: toOp.format,
        computationMode: diffComp.computationMode,
        omitLargeMesh: true,
        afterText: toOp.dataText,
        beforeText: fromOp.dataText,
        unchangedText: diffComp.unchangedText,
        addedText: diffComp.addedText,
        removedText: diffComp.removedText,
        afterDeferredKey: toOp.persisted ? `iter:${modelKey}:${toOp.iterationId}` : undefined,
        beforeDeferredKey: fromOp.persisted ? `iter:${modelKey}:${fromOp.iterationId}` : undefined,
      });

      const payload: ThreeWayDiffPayload = {
        ok: true,
        isDiff: true,
        mode: toOp.mode,
        format: toOp.format,
        computationMode: diffComp.computationMode,
        ...(diffComp.fallbackReason ? { fallbackReason: diffComp.fallbackReason } : {}),
        displayName: toOp.displayName,
        modelKey,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        sourceCode: toOp.sourceCode,
        headRef: fromOp.label,
        fromIterationId,
        toIterationId,
        fromLabel: fromOp.label,
        toLabel: toOp.label,
        ...(fromOp.description ? { fromDescription: fromOp.description } : {}),
        ...(toOp.description ? { toDescription: toOp.description } : {}),
        parameters: toOp.parameters,
        overrides: toOp.overrides,
        ...(diffComp.diffStats ? { bounds: diffComp.diffStats.combinedBounds } : {}),
        ...(diffComp.diffStats ? { triangleCount: diffComp.diffStats.currentTriangles } : {}),
        ...(diffComp.diffStats ? { diffStats: diffComp.diffStats } : {}),
        logs: [...fromOp.logs, ...toOp.logs, ...diffComp.logs],
        durationMs,
        cacheHit:
          fromOp.cacheHit &&
          toOp.cacheHit &&
          (diffComp.computationMode === 'overlay' || diffComp.csgCacheHit),
        headCacheHit: fromOp.cacheHit,
        depsSha256: toOp.depsSha256,
        headDepsSha256: fromOp.depsSha256,
        ...(diffComp.timedOut ? { timedOut: true } : {}),
        ...budget,
      };

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: `Diff ${fromOp.label} → ${toOp.label} (${diffComp.computationMode}, ${toOp.mode.toUpperCase()}) in ${durationMs} ms.`,
            },
          ],
          structuredContent: payload as unknown as Record<string, unknown>,
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'clear_iterations') {
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (projectId) {
        serverResolveAuthorizedFileForModel(modelKey, projectId);
      }

      getIterationStore().clearModel(modelKey);
      serverEvictModelDeferredAssets(modelKey);

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: 'Cleared persisted iteration timeline.' }],
          structuredContent: {
            ok: true,
            modelKey,
            cleared: true,
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'restore_iteration') {
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const iterationId = typeof args.iterationId === 'string' ? args.iterationId.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';
      const expectedCurrentDepsSha256 =
        typeof args.expectedCurrentDepsSha256 === 'string'
          ? args.expectedCurrentDepsSha256.trim()
          : '';
      const force = args.force === true;

      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (!serverIsValidIterationId(iterationId)) {
        throw new Error(`Invalid iterationId: "${iterationId}"`);
      }

      const absEntry = serverResolveAuthorizedFileForModel(modelKey, projectId);
      const store = getIterationStore();

      let targetSource = '';
      let targetLabel = iterationId;
      let targetDepsSha256 = '';

      if (iterationId === 'git_head') {
        if (!absEntry) {
          throw new Error('Cannot restore git_head for an inline model.');
        }
        const gitRes = readFileAtGitRefNode(absEntry, ref);
        if (!gitRes.ok) {
          throw new Error(gitRes.reason);
        }
        targetSource = gitRes.content;
        targetLabel = gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref;
        targetDepsSha256 = computeDepsSha256({
          entryFile: basename(absEntry),
          files: [{ path: basename(absEntry), content: targetSource, encoding: 'utf8' }],
        });
      } else {
        const loaded = store.getIteration(modelKey, iterationId);
        if (!loaded) {
          throw new Error(`Iteration "${iterationId}" not found for model "${modelKey}".`);
        }
        targetSource = loaded.sourceCode;
        targetLabel = loaded.summary.label;
        targetDepsSha256 = loaded.summary.depsSha256;
      }

      if (!absEntry) {
        const message = `Restored ${targetLabel} inline snippet source in viewer.`;
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: false,
            content: [{ type: 'text', text: message }],
            structuredContent: {
              ok: true,
              restored: true,
              isInline: true,
              driftDetected: false,
              currentDepsSha256: targetDepsSha256,
              sourceCode: targetSource,
              iterationId,
              label: targetLabel,
              message,
            },
          },
        });
        return true;
      }

      // Check disk drift guard unless force === true
      const diskBundle = collectLocalFileBundle(absEntry);
      const currentDiskDepsSha256 = computeDepsSha256({
        entryFile: diskBundle.entryFile,
        files: diskBundle.files,
        overrides: {},
      });

      const recorded = store.listIterations(modelKey);
      const latestRecorded = recorded.length > 0 ? recorded[recorded.length - 1] : undefined;
      const expectedHash = expectedCurrentDepsSha256 || latestRecorded?.depsSha256 || '';

      let matchesLatestWithOverrides = false;
      if (latestRecorded && expectedHash && currentDiskDepsSha256 !== expectedHash) {
        const latestLoaded = store.getIteration(modelKey, latestRecorded.id);
        if (latestLoaded && Object.keys(latestLoaded.overrides).length > 0) {
          const withOverridesHash = computeDepsSha256({
            entryFile: diskBundle.entryFile,
            files: diskBundle.files,
            overrides: latestLoaded.overrides,
          });
          matchesLatestWithOverrides = withOverridesHash === expectedHash;
        }
      }

      const driftDetected =
        Boolean(expectedHash) &&
        currentDiskDepsSha256 !== expectedHash &&
        !matchesLatestWithOverrides;

      if (driftDetected && !force) {
        const message =
          'Workspace file has changed on disk since the last recorded iteration. Confirm force restore to overwrite.';
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: false,
            content: [{ type: 'text', text: message }],
            structuredContent: {
              ok: true,
              restored: false,
              driftDetected: true,
              currentDepsSha256: currentDiskDepsSha256,
              sourceCode: targetSource,
              iterationId,
              label: targetLabel,
              message,
            },
          },
        });
        return true;
      }

      serverWriteFileAtomic(absEntry, targetSource);
      const restoredBundle = collectLocalFileBundle(absEntry);
      const restoredDepsSha256 = computeDepsSha256({
        entryFile: restoredBundle.entryFile,
        files: restoredBundle.files,
        overrides: {},
      });
      const message = `Restored ${basename(absEntry)} to ${targetLabel}.`;

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: message }],
          structuredContent: {
            ok: true,
            restored: true,
            driftDetected: false,
            currentDepsSha256: restoredDepsSha256,
            sourceCode: targetSource,
            iterationId,
            label: targetLabel,
            message,
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'save_pins') {
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (projectId) {
        serverResolveAuthorizedFileForModel(modelKey, projectId);
      }
      if (!Array.isArray(args.pins)) {
        throw new Error('Missing required pins array for save_pins.');
      }

      const saved = getIterationStore().savePins(modelKey, args.pins);
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: `Saved ${saved.length} spatial pin(s).` }],
          structuredContent: {
            ok: true,
            modelKey,
            savedCount: saved.length,
            pins: saved,
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action === 'get_iteration_diff_context') {
    try {
      const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
      const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
      const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';
      const targetIterationId =
        typeof args.targetIterationId === 'string' && args.targetIterationId.trim()
          ? args.targetIterationId.trim()
          : undefined;
      const maxChars =
        typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
          ? Math.floor(args.maxChars)
          : undefined;

      if (!isValidModelKey(modelKey)) {
        throw new Error(`Invalid modelKey: "${modelKey}"`);
      }
      if (!Array.isArray(args.iterationIds)) {
        throw new Error('Missing required iterationIds array for get_iteration_diff_context.');
      }

      const absEntry = serverResolveAuthorizedFileForModel(modelKey, projectId);
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const raw of args.iterationIds) {
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed) || !serverIsValidIterationId(trimmed)) continue;
        seen.add(trimmed);
        uniqueIds.push(trimmed);
        if (uniqueIds.length >= SERVER_MAX_DIFF_CONTEXT_IDS) break;
      }

      const externalSources: Record<string, { label: string; sourceCode: string }> = {};
      if (absEntry && (seen.has('git_head') || targetIterationId === 'git_head')) {
        const gitRes = readFileAtGitRefNode(absEntry, ref);
        if (gitRes.ok) {
          externalSources.git_head = {
            label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
            sourceCode: gitRes.content,
          };
        }
      }

      const store = getIterationStore();
      const diffs = store.getDiffContext(modelKey, uniqueIds, {
        targetIterationId,
        externalSources,
        maxCharsPerDiff: maxChars,
      });

      const recorded = store.listIterations(modelKey);
      const resolvedTargetId =
        targetIterationId ??
        (recorded.length > 0 ? recorded[recorded.length - 1].id : '');
      const resolvedTargetLabel =
        diffs[0]?.targetLabel ??
        (resolvedTargetId === 'git_head'
          ? externalSources.git_head?.label ?? 'HEAD'
          : recorded.find((r) => r.id === resolvedTargetId)?.label ?? 'latest');

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: `Computed ${diffs.length} historical source diff(s) against ${resolvedTargetLabel}.`,
            },
          ],
          structuredContent: {
            ok: true,
            modelKey,
            targetIterationId: resolvedTargetId,
            targetLabel: resolvedTargetLabel,
            diffs: diffs.map((d) => ({
              iterationId: d.iterationId,
              iterationLabel: d.iterationLabel,
              targetLabel: d.targetLabel,
              unifiedDiff: d.unifiedDiff,
            })),
          },
        },
      });
    } catch (err) {
      sendToolError(id, err instanceof Error ? err.message : String(err));
    }
    return true;
  }

  if (action !== undefined && action !== 'render') {
    sendToolError(id, `Unknown render_scad action: "${action}"`);
    return true;
  }

  return false;
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const { id, method, params } = req;

  if (method === 'notifications/cancelled') {
    const targetId = params?.requestId;
    if (typeof targetId === 'string' || typeof targetId === 'number') {
      wasmPool?.cancelByRpcId(targetId);
    }
    return;
  }

  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientCaps = params?.capabilities as
          | { extensions?: Record<string, unknown> }
          | undefined;
        clientSupportsUi = Boolean(clientCaps?.extensions?.['io.modelcontextprotocol/ui']);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params?.protocolVersion as string) || '2025-03-26',
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              extensions: {
                'io.modelcontextprotocol/ui': {},
              },
            },
            _meta: {
              runtime: {
                nodeVersion: NODE_RUNTIME_INFO.nodeVersion,
                nodeMajor: NODE_RUNTIME_INFO.nodeMajor,
                ...(NODE_RUNTIME_INFO.electronVersion
                  ? { electronVersion: NODE_RUNTIME_INFO.electronVersion }
                  : {}),
                isBundledRuntime: NODE_RUNTIME_INFO.isBundledRuntime,
                isSupported: NODE_RUNTIME_INFO.isSupported,
                label: NODE_RUNTIME_INFO.label,
                ...(NODE_RUNTIME_INFO.warning ? { warning: NODE_RUNTIME_INFO.warning } : {}),
              },
            },
          },
        });
        return;
      }

      case 'ping': {
        sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      case 'tools/list': {
        sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      case 'resources/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: VIEWER_RESOURCE_URI,
                name: 'OpenSCAD Interactive 3D/2D Viewer',
                description: 'WebGL2 CAD 3D and 2D SVG viewer for OpenSCAD models.',
                mimeType: 'text/html;profile=mcp-app',
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: [],
                      resourceDomains: [],
                    },
                  },
                },
              },
            ],
          },
        });
        return;
      }

      case 'resources/read': {
        const uri = params?.uri as string | undefined;
        if (uri !== VIEWER_RESOURCE_URI) {
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Unknown resource URI: ${String(uri)}` },
          });
          return;
        }
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: VIEWER_RESOURCE_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: getViewerHtml(),
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: [],
                      resourceDomains: [],
                    },
                  },
                },
              },
            ],
          },
        });
        return;
      }

      case 'tools/call': {
        const toolName = params?.name as string | undefined;
        const args = (params?.arguments ?? {}) as Record<string, unknown>;

        if (toolName === 'view_scad_file') {
          const file = args.file as { name?: string; resourceUri?: string } | undefined;
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Opened ${file?.name ?? 'OpenSCAD file'} in viewer.` }],
              structuredContent: {
                file: file ?? null,
              },
            },
          });
          return;
        }

        if (toolName === 'render_scad') {
          const handled = await handleRenderScadAction(id, args);
          if (handled) {
            return;
          }

          if (typeof args.deferredMeshId === 'string') {
            const deferredId = args.deferredMeshId;
            const cached = serverGetDeferredAsset(deferredId);
            if (cached) {
              sendJsonRpc({
                jsonrpc: '2.0',
                id,
                result: {
                  isError: false,
                  content: [{ type: 'text', text: 'Loaded cached geometry.' }],
                  structuredContent: {
                    ok: true,
                    mode: cached.mode,
                    format: cached.format,
                    dataText: cached.dataText,
                  },
                },
              });
              return;
            }

            // Tier 1 deterministic iteration fallback (survives RAM eviction & server restarts)
            const iterMatch = SERVER_ITER_DEFERRED_ID_RE.exec(deferredId);
            if (iterMatch) {
              const [, iterModelKey, iterId] = iterMatch;
              if (VALID_MODEL_KEY_RE.test(iterModelKey) && isValidIterationId(iterId)) {
                const resolved = await serverResolvePersistedIterationMesh(iterModelKey, iterId, {
                  timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
                  rpcRequestId: id,
                });
                if (resolved) {
                  cacheDeferredAsset(
                    {
                      mode: resolved.mode,
                      format: resolved.format,
                      dataText: resolved.dataText,
                    },
                    deferredId
                  );
                  sendJsonRpc({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError: false,
                      content: [{ type: 'text', text: 'Loaded persisted iteration geometry.' }],
                      structuredContent: {
                        ok: true,
                        mode: resolved.mode,
                        format: resolved.format,
                        dataText: resolved.dataText,
                      },
                    },
                  });
                  return;
                }
              }
            }

            sendJsonRpc({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: 'Deferred mesh expired; re-render required.' }],
                structuredContent: {
                  ok: false,
                  error: 'Deferred mesh expired',
                },
              },
            });
            return;
          }
        }

        if (toolName === 'preview_openscad' || toolName === 'render_scad') {
          const recordTrigger: 'llm' | 'manual' | 'customizer_save' | undefined =
            toolName === 'preview_openscad'
              ? 'llm'
              : args.recordTrigger === 'manual' || args.recordTrigger === 'customizer_save'
                ? args.recordTrigger
                : undefined;
          const changeDescription = normalizeIterationDescription(
            typeof args.changeDescription === 'string'
              ? args.changeDescription
              : typeof args.description === 'string'
                ? args.description
                : undefined
          );

          const evalResult = await evaluateScad({
            code: typeof args.code === 'string' ? args.code : undefined,
            // Only model-facing preview_openscad may supply a raw filePath; iframe render_scad uses opaque projectId
            filePath:
              toolName === 'preview_openscad' && typeof args.filePath === 'string'
                ? args.filePath
                : undefined,
            projectId:
              toolName === 'render_scad' && typeof args.projectId === 'string'
                ? args.projectId
                : undefined,
            displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
            changeDescription,
            backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
            overrides: sanitizeOverrides(args.overrides),
            exportFormat:
              args.exportFormat === 'stl' ||
              args.exportFormat === 'off' ||
              args.exportFormat === '3mf' ||
              args.exportFormat === 'svg'
                ? args.exportFormat
                : undefined,
            omitLargeMesh: true,
            writeHtmlPreview: toolName === 'preview_openscad' && !clientSupportsUi,
            outputHtmlPath:
              toolName === 'preview_openscad' && typeof args.outputHtmlPath === 'string'
                ? args.outputHtmlPath
                : undefined,
            recordTrigger,
            requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
            supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            rpcRequestId: id,
          });
          sendJsonRpc({ jsonrpc: '2.0', id, result: evalResult });
          return;
        }

        if (toolName === 'diff_openscad') {
          const diffResult = await evaluateScadDiff({
            filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            beforeCode: typeof args.beforeCode === 'string' ? args.beforeCode : undefined,
            afterCode: typeof args.afterCode === 'string' ? args.afterCode : undefined,
            displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
            backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
            overrides: sanitizeOverrides(args.overrides),
            computationMode: args.computationMode === 'overlay' ? 'overlay' : 'csg3',
            omitLargeMesh: true,
            writeHtmlPreview: !clientSupportsUi,
            outputHtmlPath:
              typeof args.outputHtmlPath === 'string' ? args.outputHtmlPath : undefined,
            requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
            supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            rpcRequestId: id,
          });
          sendJsonRpc({ jsonrpc: '2.0', id, result: diffResult });
          return;
        }

        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${String(toolName)}` },
        });
        return;
      }

      default: {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

let shuttingDown = false;
function shutdownAndExit(code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const cleanup = wasmPool ? wasmPool.dispose() : Promise.resolve();
  void cleanup.finally(() => process.exit(code));
}

ensureValidProcessCwd();
if (!NODE_RUNTIME_INFO.isSupported && NODE_RUNTIME_INFO.warning) {
  process.stderr.write(`[openscad-preview] ${NODE_RUNTIME_INFO.warning}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcRequest;
    void handleRequest(parsed);
  } catch {
    // Ignore malformed stdin lines
  }
});
rl.on('close', () => {
  shutdownAndExit(0);
});
process.on('SIGINT', () => shutdownAndExit(0));
process.on('SIGTERM', () => shutdownAndExit(0));
