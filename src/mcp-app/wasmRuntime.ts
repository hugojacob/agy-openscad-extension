// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOffMesh } from '../shared/offParser.ts';
import { formatOpenScadValue } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  IterationSummary,
  LogEntry,
  RenderBackend,
  TimelineMetadata,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import { resolveGitHeadSummaryAsync, type ResolvedGitHeadSummary } from './gitSource.ts';
import {
  IterationStore,
  isValidIterationId,
  isValidModelKey,
  type LoadedIterationRecord,
} from './iterationStore.ts';
import { defaultServerLogger, type ServerLogger } from './logger.ts';
import { PATH_SEC_VALID_DEFINE_KEY, type LocalFileBundle } from './pathSecurity.ts';
import {
  WasmWorkerPool,
  computeDepsSha256,
  resolveWorkerScriptPath,
  type CustomizerOverrideValue,
  type WasmRenderResponse,
} from './wasmEngine.ts';
import {
  detectNodeRuntimeInfo,
  type BundledFontData,
  type WasmOutputSpec,
} from './wasmWorkerTypes.ts';
import {
  collectExternalLibraryFilesAsync,
  collectProjectFontsAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';

export const NODE_RUNTIME_INFO = detectNodeRuntimeInfo();

export function serverWithRuntimeLogs(logs: LogEntry[]): LogEntry[] {
  if (!NODE_RUNTIME_INFO.isSupported && NODE_RUNTIME_INFO.warning) {
    return [{ severity: 'warning', message: NODE_RUNTIME_INFO.warning }, ...logs];
  }
  return logs;
}

const RUNTIME_FONTS_CONF_XML = `<?xml version="1.0"?>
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

let runtimeWasmPool: WasmWorkerPool | null = null;
let runtimeIterationStore: IterationStore | null = null;
let runtimeCachedFonts: BundledFontData[] | null = null;
const runtimeKnown2dRenderKeys = new Set<string>();

export function getServerDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export function getPluginRoot(): string {
  if (process.env.PLUGIN_ROOT) {
    return resolve(process.env.PLUGIN_ROOT);
  }
  return resolve(getServerDir(), '..');
}

export function resolveWasmDir(): string {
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

export function loadAvailableFonts(): BundledFontData[] {
  if (runtimeCachedFonts !== null) {
    return runtimeCachedFonts;
  }
  const found: BundledFontData[] = [];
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
        const isBundledDir = dir === join(getPluginRoot(), 'fonts');
        if (!isBundledDir && !preferredNames.has(entry)) continue;
        if (seen.has(entry)) continue;
        const full = join(dir, entry);
        if (!statSync(full).isFile()) continue;
        seen.add(entry);
        found.push({ name: entry, bytes: new Uint8Array(readFileSync(full)) });
      }
      } catch (fontErr) {
        defaultServerLogger.debug('Skipped unreadable font directory', {
          component: 'wasmRuntime',
          dir,
          error: fontErr,
        });
      }
    if (found.length > 0 && dir === join(getPluginRoot(), 'fonts')) {
      break;
    }
  }

  runtimeCachedFonts = found;
  return found;
}

export function getWasmPool(): WasmWorkerPool {
  if (!runtimeWasmPool) {
    runtimeWasmPool = new WasmWorkerPool({
      wasmDir: resolveWasmDir(),
      workerScriptPath: resolveWorkerScriptPath(getServerDir(), getPluginRoot()),
      fonts: loadAvailableFonts(),
      fontsConfXml: RUNTIME_FONTS_CONF_XML,
    });
  }
  return runtimeWasmPool;
}

export function getWasmPoolIfInitialized(): WasmWorkerPool | null {
  return runtimeWasmPool;
}

export async function disposeWasmPool(): Promise<void> {
  if (runtimeWasmPool) {
    const pool = runtimeWasmPool;
    runtimeWasmPool = null;
    await pool.dispose();
  }
}

export function getIterationStore(): IterationStore {
  if (!runtimeIterationStore) {
    runtimeIterationStore = new IterationStore();
  }
  return runtimeIterationStore;
}

export function remember2dRenderKey(key: string): void {
  runtimeKnown2dRenderKeys.add(key);
  if (runtimeKnown2dRenderKeys.size > 64) {
    const oldest = runtimeKnown2dRenderKeys.values().next().value;
    if (oldest) runtimeKnown2dRenderKeys.delete(oldest);
  }
}

export function serverIsValidIterationId(id: string): boolean {
  return id === 'git_head' || isValidIterationId(id);
}

export async function runOpenScad(params: {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  args: string[];
  overrides?: Record<string, CustomizerOverrideValue>;
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
  preRunEnv?: Record<string, string>;
  timeoutMs?: number;
  supersedeKey?: string;
  supersedeGroupId?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<WasmRenderResponse> {
  return await getWasmPool().render(params);
}

export function serverBuildDefineArgs(
  backend: RenderBackend,
  overrides: Record<string, CustomizerOverrideValue>
): string[] {
  const args = [`--backend=${backend}`];
  for (const [k, v] of Object.entries(overrides)) {
    if (PATH_SEC_VALID_DEFINE_KEY.test(k)) {
      args.push('-D', `${k}=${formatOpenScadValue(v)}`);
    }
  }
  return args;
}

export async function serverRenderOffWith2dFallback(params: {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  overrides: Record<string, CustomizerOverrideValue>;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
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
    libraryFiles: params.libraryFiles,
    projectFonts: params.projectFonts,
    overrides: params.overrides,
  });
  const known2dKey = `${precomputedDepsHash}:${params.backend}`;
  const prefer2dDirect = runtimeKnown2dRenderKeys.has(known2dKey);
  const initialFmt: 'off' | 'svg' = prefer2dDirect ? 'svg' : 'off';

  let result = await runOpenScad({
    files: params.files,
    entryFile: params.entryFile,
    backend: params.backend,
    args: [...baseArgs],
    overrides: params.overrides,
    libraryFiles: params.libraryFiles,
    projectFonts: params.projectFonts,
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
      libraryFiles: params.libraryFiles,
      projectFonts: params.projectFonts,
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

export async function serverBuildTimelineMetadata(params: {
  modelKey: string;
  isInline: boolean;
  absFilePath?: string;
  displayName: string;
  activeIterationId?: string;
  recordedIterations?: IterationSummary[];
  ref?: string;
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'>;
  preloadedGitHead?: ResolvedGitHeadSummary | null;
  store?: IterationStore;
}): Promise<{ timeline: TimelineMetadata; gitHead: ResolvedGitHeadSummary | null }> {
  const store = params.store ?? getIterationStore();
  const [recorded, persistedPins, legacyMigrationCount] = await Promise.all([
    params.recordedIterations !== undefined
      ? Promise.resolve(params.recordedIterations)
      : store.listIterationsAsync(params.modelKey),
    store.getPinsAsync(params.modelKey),
    store.countPendingLegacyParameterMigrationAsync(params.modelKey),
  ]);
  const latestMode: '3d' | '2d' =
    recorded.length > 0 ? recorded[recorded.length - 1].mode : '3d';

  const gitHead =
    params.preloadedGitHead !== undefined
      ? params.preloadedGitHead
      : !params.isInline
        ? await resolveGitHeadSummaryAsync(
            params.absFilePath,
            params.displayName,
            latestMode,
            params.ref ?? 'HEAD',
            params.preloadedLocalBundle
          )
        : null;

  const iterations: IterationSummary[] = gitHead ? [gitHead.summary, ...recorded] : [...recorded];

  return {
    timeline: {
      modelKey: params.modelKey,
      hasGitHead: Boolean(gitHead),
      isInline: params.isInline,
      iterations,
      ...(params.activeIterationId ? { activeIterationId: params.activeIterationId } : {}),
      ...(legacyMigrationCount > 0 ? { needsParameterMigration: true, legacyMigrationCount } : {}),
      persistedPins,
    },
    gitHead,
  };
}

export async function serverResolvePersistedIterationMesh(
  modelKey: string,
  iterationId: string,
  options?: {
    store?: IterationStore;
    loadIterationAsync?: (
      modelKey: string,
      iterationId: string
    ) => Promise<LoadedIterationRecord | null>;
    absEntry?: string;
    workspaceRoot?: string;
    logger?: ServerLogger;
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
  const logger = options?.logger ?? defaultServerLogger;
  const store = options?.store ?? getIterationStore();
  const loaded = options?.loadIterationAsync
    ? await options.loadIterationAsync(modelKey, iterationId)
    : await store.getIterationAsync(modelKey, iterationId);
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

  const effectiveFiles =
    loaded.files.length > 0
      ? loaded.files
      : loaded.sourceCode
        ? [{ path: loaded.entryFile || 'main.scad', content: loaded.sourceCode, encoding: 'utf8' as const }]
        : [];
  if (effectiveFiles.length === 0) {
    return null;
  }

  let wsRoot = options?.workspaceRoot;
  if (!wsRoot && options?.absEntry) {
    const absEntryPath = options.absEntry;
    wsRoot = await resolveWorkspaceRootAsync(absEntryPath).catch(() => dirname(absEntryPath));
  }
  const [extLibs, projectFonts] = await Promise.all([
    collectExternalLibraryFilesAsync(effectiveFiles, wsRoot, {
      logger,
    }),
    wsRoot
      ? collectProjectFontsAsync(wsRoot, options?.absEntry ? dirname(options.absEntry) : undefined)
      : Promise.resolve([]),
  ]);

  const rendered = await serverRenderOffWith2dFallback({
    files: effectiveFiles,
    entryFile: loaded.entryFile,
    libraryFiles: extLibs.libraryFiles,
    projectFonts,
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
      await new Promise<void>((r) => setImmediate(r));
      const parsed = parseOffMesh(dataText);
      bounds = parsed.bounds;
      triangleCount = parsed.triangleCount;
    } catch (parseErr) {
      logger.debug('Preserving prior iteration bounds after OFF parse failure', {
        component: 'wasmRuntime',
        modelKey,
        iterationId,
        error: parseErr,
      });
    }
  }

  await store.cacheIterationMeshAsync(modelKey, iterationId, {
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
