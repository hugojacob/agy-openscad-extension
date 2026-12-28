// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { basename, dirname } from 'node:path';
import {
  computeThreeWayDiffStats,
  formatSignedDelta,
  type ThreeWayDiffStats,
} from '../shared/geometryDiff.ts';
import {
  buildIterationParameterSnapshot,
  generateFallbackIterationDescription,
} from '../shared/iterationHistory.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  DiffComputationMode,
  LogEntry,
  ParameterValue,
  RenderBackend,
  StandaloneTimelineEntry,
  ThreeWayDiffPayload,
  TimelineMetadata,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import { serverApplyDiffInlineBudget } from './deferredAssets.ts';
import { loadGitRefBundleAsync } from './gitSource.ts';
import { computeModelKey } from './iterationStore.ts';
import type { LocalFileBundle } from './pathSecurity.ts';
import {
  getDefaultServerContext,
  type ProgressReporter,
  type ServerContext,
} from './serverContext.ts';
import {
  serverBuildStandaloneTimelineAsync,
  writeStandalonePreviewHtmlAsync,
} from './standaloneHtml.ts';
import {
  computeThreeWay3mfMeshDiff,
  computeThreeWayMeshDiff,
  computeTwoWaySvgDiff,
} from './wasmDiffEngine.ts';
import type { CustomizerOverrideValue } from './wasmEngine.ts';
import {
  NODE_RUNTIME_INFO,
  getWasmPool,
  runOpenScad,
  serverBuildDefineArgs,
  serverBuildTimelineMetadata,
  serverRenderOffWith2dFallback,
  serverWithRuntimeLogs,
} from './wasmRuntime.ts';
import {
  collectExternalLibraryFilesAsync,
  collectProjectFontsAsync,
  collectWorkspaceProjectBundleAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';

export interface ServerDiffScadSource {
  files: WorkspaceFilePayload[];
  entryFile: string;
  overrides?: Record<string, CustomizerOverrideValue>;
  absEntry?: string;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
}

export interface DiffComputationOutcome {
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
}

export interface ResolvedDiffOperand {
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
  parameterState: Record<string, ParameterValue>;
  parameterMetadataMissing?: boolean;
  bounds?: BoundingBox;
  triangleCount?: number;
  logs: LogEntry[];
  errorSummary?: string;
  depsSha256: string;
  dataText?: string;
  files?: WorkspaceFilePayload[];
  entryFile?: string;
  absEntry?: string;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
  hasCachedMesh: boolean;
  cacheHit: boolean;
  gitBundleCacheHit?: boolean;
  persisted: boolean;
}

export async function serverExecuteDiffComputation(params: {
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
  serverContext?: ServerContext;
}): Promise<DiffComputationOutcome> {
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

    const pool = params.serverContext ? params.serverContext.getWasmPool() : getWasmPool();
    let csgRes = await computeThreeWayMeshDiff(pool, params.beforeText, params.afterText, {
      backend: params.backend,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
      parsedA: headMesh,
      parsedB: currentMesh,
    });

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
      const renderHighPrecision3mf = async (src: ServerDiffScadSource) => {
        let libraryFiles = src.libraryFiles;
        let projectFonts = src.projectFonts;
        if (libraryFiles === undefined || projectFonts === undefined) {
          const wsRoot = src.absEntry
            ? await resolveWorkspaceRootAsync(src.absEntry).catch(() => dirname(src.absEntry!))
            : process.env.OPENSCAD_WORKSPACE_ROOT;
          const [extLibs, fonts] = await Promise.all([
            libraryFiles === undefined
              ? collectExternalLibraryFilesAsync(src.files, wsRoot)
              : Promise.resolve({ libraryFiles }),
            projectFonts === undefined
              ? wsRoot
                ? collectProjectFontsAsync(wsRoot, src.absEntry ? dirname(src.absEntry) : undefined)
                : Promise.resolve([])
              : Promise.resolve(projectFonts),
          ]);
          libraryFiles = extLibs.libraryFiles;
          projectFonts = fonts;
        }
        return runOpenScad({
          files: src.files,
          entryFile: src.entryFile,
          backend: params.backend,
          args: [
            ...serverBuildDefineArgs(params.backend, src.overrides ?? {}),
            '-O',
            'export-3mf/decimal-precision=16',
          ],
          overrides: src.overrides,
          libraryFiles,
          projectFonts,
          outputs: [{ path: '/out/model.3mf', exportFormat: '3mf' }],
          timeoutMs: params.timeoutMs,
          supersedeKey: params.supersedeKey,
          supersedeGroupId: retryGroupId,
          requestKey: params.requestKey,
          rpcRequestId: params.rpcRequestId,
        });
      };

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

  const svgPool = params.serverContext ? params.serverContext.getWasmPool() : getWasmPool();
  const svgRes = await computeTwoWaySvgDiff(svgPool, params.beforeText, params.afterText, {
    backend: params.backend,
    timeoutMs: params.timeoutMs,
    supersedeKey: params.supersedeKey,
    requestKey: params.requestKey,
    rpcRequestId: params.rpcRequestId,
  });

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

export async function evaluateScadDiff(params: {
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
  serverContext?: ServerContext;
  onProgress?: ProgressReporter;
}) {
  const start = performance.now();
  const ctx = params.serverContext ?? getDefaultServerContext();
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
  let currentLibraryFiles: WorkspaceFilePayload[] = [];
  let headLibraryFiles: WorkspaceFilePayload[] = [];
  let currentProjectFonts: WorkspaceFilePayload[] = [];
  let headProjectFonts: WorkspaceFilePayload[] = [];
  let diffWarningLogs: LogEntry[] = [];
  let projectId: string | undefined = params.projectId;
  let absEntry: string | undefined;
  let localBundle: LocalFileBundle | undefined;
  let headRef = requestedRef;
  let headDescription: string | undefined;

  try {
    params.onProgress?.(0, 4, 'Resolving diff sources');
    const resolvedFilePath =
      params.filePath ?? (projectId ? ctx.authorizedProjects.get(projectId) : undefined);

    if (projectId && !resolvedFilePath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }

    if (resolvedFilePath) {
      const wsBundle = await collectWorkspaceProjectBundleAsync(resolvedFilePath, {
        logger: ctx.logger,
      });
      localBundle = wsBundle;
      absEntry = wsBundle.absEntry;
      entryFile = wsBundle.entryFile;
      currentSource = wsBundle.sourceCode;
      currentFiles = wsBundle.files;
      currentLibraryFiles = wsBundle.libraryFiles;
      currentProjectFonts = wsBundle.projectFonts;
      for (const w of wsBundle.warnings) {
        diffWarningLogs.push({ severity: 'warning', message: w });
      }
      displayName = params.displayName || basename(wsBundle.absEntry);
      projectId = ctx.authorizedProjects.register(wsBundle.absEntry);

      const gitBundle = await loadGitRefBundleAsync(wsBundle.absEntry, requestedRef, wsBundle);
      if (!gitBundle.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `OpenSCAD Diff unavailable: ${gitBundle.reason}` }],
          structuredContent: {
            ok: false,
            isDiff: true,
            error: gitBundle.reason,
            displayName,
            projectId,
            logs: [{ severity: 'info' as const, message: gitBundle.reason }],
            durationMs: Math.round(performance.now() - start),
          },
        };
      }
      headRef = gitBundle.ref;
      headSource = gitBundle.content;
      headDescription = gitBundle.commitSubject ?? `Git ${gitBundle.ref} baseline`;
      headFiles = gitBundle.files;
      headLibraryFiles = gitBundle.libraryFiles;
      headProjectFonts = gitBundle.projectFonts;
      for (const w of gitBundle.warnings) {
        diffWarningLogs.push({ severity: 'warning', message: w });
      }
    } else if (typeof params.beforeCode === 'string' && typeof params.afterCode === 'string') {
      headRef = params.ref?.trim() || 'Before';
      headDescription = headRef === 'Before' ? 'Before snippet' : `${headRef} baseline`;
      currentSource = params.afterCode;
      headSource = params.beforeCode;
      currentFiles = [{ path: entryFile, content: currentSource, encoding: 'utf8' }];
      headFiles = [{ path: entryFile, content: headSource, encoding: 'utf8' }];
      const [curLibs, headLibs] = await Promise.all([
        collectExternalLibraryFilesAsync(currentFiles, process.env.OPENSCAD_WORKSPACE_ROOT, {
          logger: ctx.logger,
        }),
        collectExternalLibraryFilesAsync(headFiles, process.env.OPENSCAD_WORKSPACE_ROOT, {
          logger: ctx.logger,
        }),
      ]);
      currentLibraryFiles = curLibs.libraryFiles;
      headLibraryFiles = headLibs.libraryFiles;
      for (const w of [...curLibs.warnings, ...headLibs.warnings]) {
        diffWarningLogs.push({ severity: 'warning', message: w });
      }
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

    const pool = ctx.getWasmPool();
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
        libraryFiles: currentLibraryFiles,
        projectFonts: currentProjectFonts,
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
        libraryFiles: headLibraryFiles,
        projectFonts: headProjectFonts,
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
          logs: [...diffWarningLogs, ...currentRender.logs],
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
          logs: [...diffWarningLogs, ...currentRender.logs, ...headRender.logs],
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
          logs: [...diffWarningLogs, { severity: 'error' as const, message: errText }],
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    const diffMode: '3d' | '2d' = currentWrapped.mode;
    const diffFormat: 'off' | 'svg' = currentWrapped.format;
    const currentText = Buffer.from(currentRender.data).toString('utf8');
    const headText = Buffer.from(headRender.data).toString('utf8');

    params.onProgress?.(2, 4, `Computing ${requestedMode} visual geometry diff`);
    const diffComp = await serverExecuteDiffComputation({
      mode: diffMode,
      requestedMode,
      beforeText: headText,
      afterText: currentText,
      beforeScad: {
        files: headFiles,
        entryFile,
        overrides,
        libraryFiles: headLibraryFiles,
        projectFonts: headProjectFonts,
      },
      afterScad: {
        files: currentFiles,
        entryFile,
        overrides,
        libraryFiles: currentLibraryFiles,
        projectFonts: currentProjectFonts,
      },
      backend,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
      serverContext: ctx,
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
          logs: [...diffWarningLogs, ...currentRender.logs, ...headRender.logs, ...diffComp.logs],
          durationMs,
        },
      };
    }

    params.onProgress?.(3, 4, 'Packaging diff geometry');
    const combinedLogs = [
      ...diffWarningLogs,
      ...currentRender.logs,
      ...headRender.logs,
      ...diffComp.logs,
    ];
    const parameters = parseCustomizerParameters(currentSource);
    const budget = serverApplyDiffInlineBudget(
      {
        mode: diffMode,
        format: diffFormat,
        computationMode: diffComp.computationMode,
        omitLargeMesh: Boolean(params.omitLargeMesh),
        afterText: currentText,
        beforeText: headText,
        unchangedText: diffComp.unchangedText,
        addedText: diffComp.addedText,
        removedText: diffComp.removedText,
      },
      ctx.deferredAssets
    );

    const modelIdentity = computeModelKey({ filePath: absEntry, displayName });
    let readOnlyTimeline: TimelineMetadata | undefined;
    let readOnlyStore: ReturnType<ServerContext['getIterationStore']> | undefined;
    let readOnlyLoadIterationAsync:
      | Awaited<ReturnType<ServerContext['resolveIterationStoreForModelAsync']>>['loadIterationAsync']
      | undefined;
    let toDescription: string | undefined;
    let matchingCurrentIterId: string | undefined;
    try {
      const storeHandle = await ctx.resolveIterationStoreForModelAsync({
        absEntry,
        modelKey: modelIdentity.modelKey,
        projectId,
        ensureGit: false,
      });
      readOnlyStore = storeHandle.store;
      readOnlyLoadIterationAsync = storeHandle.loadIterationAsync;
      const existingIters = await storeHandle.store.listIterationsAsync(modelIdentity.modelKey);
      if (existingIters.length > 0) {
        const latestRecorded = existingIters[existingIters.length - 1];
        if (
          latestRecorded.status === 'ok' &&
          latestRecorded.depsSha256 === currentRender.depsSha256
        ) {
          matchingCurrentIterId = latestRecorded.id;
        }
        const built = await serverBuildTimelineMetadata({
          modelKey: modelIdentity.modelKey,
          isInline: modelIdentity.isInline,
          absFilePath: absEntry,
          displayName,
          activeIterationId: latestRecorded.id,
          recordedIterations: existingIters,
          preloadedLocalBundle: localBundle,
          store: storeHandle.store,
        });
        readOnlyTimeline = built.timeline;
        for (let i = existingIters.length - 1; i >= 0; i--) {
          if (
            existingIters[i].depsSha256 === currentRender.depsSha256 &&
            existingIters[i].description
          ) {
            toDescription = existingIters[i].description;
            break;
          }
        }
      }
    } catch (timelineErr) {
      ctx.logger.debug('Skipped optional read-only timeline hydration during diff_openscad', {
        component: 'diffService',
        rpcId: params.rpcRequestId,
        error: timelineErr,
      });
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

    const headParameters = parseCustomizerParameters(headSource);
    const { parameterState: fromParameterState } = buildIterationParameterSnapshot(
      headParameters,
      overrides
    );
    const { parameterState: toParameterState } = buildIterationParameterSnapshot(
      parameters,
      overrides
    );

    const payload: ThreeWayDiffPayload = {
      ok: true,
      isDiff: true,
      headRef,
      ...(readOnlyTimeline?.hasGitHead && headRef === 'HEAD'
        ? {
            fromIterationId: 'git_head',
            ...(matchingCurrentIterId ? { toIterationId: matchingCurrentIterId } : {}),
          }
        : {}),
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
      fromParameters: headParameters,
      fromOverrides: overrides,
      fromParameterState,
      parameters,
      overrides,
      parameterState: toParameterState,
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
          standaloneTimeline = await serverBuildStandaloneTimelineAsync({
            modelKey: modelIdentity.modelKey,
            timeline: readOnlyTimeline,
            activeIds: readOnlyTimeline.activeIterationId
              ? ['git_head', readOnlyTimeline.activeIterationId]
              : ['git_head'],
            inlineMeshes: { git_head: headText },
            inlineSources: { git_head: headSource },
            store: readOnlyStore,
            loadIterationAsync: readOnlyLoadIterationAsync,
          });
          htmlTimeline = {
            ...readOnlyTimeline,
            standaloneEntries: standaloneTimeline,
          };
        }

        const previewHtmlPath = await writeStandalonePreviewHtmlAsync(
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
          absEntry ? dirname(absEntry) : undefined,
          ctx.getViewerHtml
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive diff preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        ctx.logger.warn('Could not write standalone HTML diff preview', {
          component: 'diffService',
          rpcId: params.rpcRequestId,
          error: htmlErr,
        });
        summary += `\n(Warning: could not write standalone HTML diff preview: ${msg})`;
      }
    }

    params.onProgress?.(4, 4, 'Diff complete');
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
      content: [
        {
          type: 'text',
          text: `OpenSCAD diff error (${durationMs} ms, ${NODE_RUNTIME_INFO.label}): ${errText}`,
        },
      ],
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

export async function serverLoadIterationOperand(params: {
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
  serverContext?: ServerContext;
}): Promise<ResolvedDiffOperand> {
  if (params.iterationId === 'git_head') {
    if (!params.absEntry) {
      throw new Error('Git HEAD baseline is only available for Git-tracked workspace .scad files.');
    }
    const gitBundle = await loadGitRefBundleAsync(params.absEntry, params.ref ?? 'HEAD');
    if (!gitBundle.ok) {
      throw new Error(gitBundle.reason);
    }

    const rendered = await serverRenderOffWith2dFallback({
      files: gitBundle.files,
      entryFile: gitBundle.entryFile,
      backend: params.backend,
      overrides: {},
      libraryFiles: gitBundle.libraryFiles,
      projectFonts: gitBundle.projectFonts,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      supersedeGroupId: params.supersedeGroupId,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    const gitWarnLogs: LogEntry[] = gitBundle.warnings.map((message) => ({
      severity: 'warning',
      message,
    }));

    const parameters = parseCustomizerParameters(gitBundle.content);
    const { parameterState: headParameterState } = buildIterationParameterSnapshot(parameters, {});
    const label = gitBundle.ref === 'HEAD' ? 'HEAD' : gitBundle.ref;
    const headDescription = gitBundle.commitSubject ?? `Git ${label} baseline`;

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
        displayName: basename(params.absEntry) || gitBundle.entryFile,
        sourceCode: gitBundle.content,
        parameters,
        overrides: {},
        parameterState: headParameterState,
        logs: [...gitWarnLogs, ...rendered.result.logs],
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
      await new Promise<void>((r) => setImmediate(r));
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
      displayName: basename(params.absEntry) || gitBundle.entryFile,
      sourceCode: gitBundle.content,
      parameters,
      overrides: {},
      parameterState: headParameterState,
      bounds,
      triangleCount,
      logs: [...gitWarnLogs, ...rendered.result.logs],
      depsSha256: rendered.result.depsSha256,
      dataText,
      files: gitBundle.files,
      entryFile: gitBundle.entryFile,
      libraryFiles: gitBundle.libraryFiles,
      projectFonts: gitBundle.projectFonts,
      hasCachedMesh: rendered.result.cacheHit,
      cacheHit: rendered.result.cacheHit,
      gitBundleCacheHit: gitBundle.cacheHit,
      persisted: false,
    };
  }

  const sctx = params.serverContext ?? getDefaultServerContext();
  const storeHandle = await sctx.resolveIterationStoreForModelAsync({
    absEntry: params.absEntry,
    modelKey: params.modelKey,
    ensureGit: false,
  });
  const store = storeHandle.store;
  const loaded = await storeHandle.loadIterationAsync(params.modelKey, params.iterationId);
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
      parameterState: loaded.parameterState,
      ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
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
      parameterState: loaded.parameterState,
      ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
      bounds: loaded.summary.bounds,
      triangleCount: loaded.summary.triangleCount,
      logs: loaded.logs,
      depsSha256: loaded.summary.depsSha256,
      dataText: loaded.dataText,
      files: loaded.files,
      entryFile: loaded.entryFile,
      ...(params.absEntry ? { absEntry: params.absEntry } : {}),
      hasCachedMesh: true,
      cacheHit: true,
      persisted: true,
    };
  }

  const effectiveFiles =
    loaded.files.length > 0
      ? loaded.files
      : loaded.sourceCode
        ? [{ path: loaded.entryFile || 'main.scad', content: loaded.sourceCode, encoding: 'utf8' as const }]
        : [];

  const iterWsRoot = params.absEntry
    ? await resolveWorkspaceRootAsync(params.absEntry).catch(
        () => storeHandle.workspaceRoot ?? dirname(params.absEntry!)
      )
    : (storeHandle.workspaceRoot ?? process.env.OPENSCAD_WORKSPACE_ROOT);
  const [iterExtLibs, iterProjectFonts] = await Promise.all([
    collectExternalLibraryFilesAsync(effectiveFiles, iterWsRoot, { logger: sctx.logger }),
    iterWsRoot
      ? collectProjectFontsAsync(iterWsRoot, params.absEntry ? dirname(params.absEntry) : undefined)
      : Promise.resolve([]),
  ]);

  const rendered = await serverRenderOffWith2dFallback({
    files: effectiveFiles,
    entryFile: loaded.entryFile,
    backend: loaded.backend,
    overrides: loaded.overrides,
    libraryFiles: iterExtLibs.libraryFiles,
    projectFonts: iterProjectFonts,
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
      parameterState: loaded.parameterState,
      ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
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
    await new Promise<void>((r) => setImmediate(r));
    const parsed = parseOffMesh(dataText);
    bounds = parsed.bounds;
    triangleCount = parsed.triangleCount;
  }

  await store.cacheIterationMeshAsync(params.modelKey, loaded.summary.id, {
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
    parameterState: loaded.parameterState,
    ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
    bounds,
    triangleCount,
    logs: rendered.result.logs,
    depsSha256: loaded.summary.depsSha256,
    dataText,
    files: effectiveFiles,
    entryFile: loaded.entryFile,
    libraryFiles: iterExtLibs.libraryFiles,
    projectFonts: iterProjectFonts,
    hasCachedMesh: true,
    cacheHit: rendered.result.cacheHit,
    persisted: true,
  };
}
