// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { basename, dirname } from 'node:path';
import {
  buildIterationParameterSnapshot,
  normalizeIterationDescription,
} from '../shared/iterationHistory.ts';
import { parseOffMesh } from '../shared/offParser.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  LogEntry,
  RenderBackend,
  StandaloneTimelineEntry,
  TimelineMetadata,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import { MAX_INLINE_MESH_BYTES } from './deferredAssets.ts';
import type { ResolvedGitHeadSummary } from './gitSource.ts';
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
import type { CustomizerOverrideValue, WasmRenderResponse } from './wasmEngine.ts';
import {
  NODE_RUNTIME_INFO,
  runOpenScad,
  serverBuildDefineArgs,
  serverBuildTimelineMetadata,
  serverRenderOffWith2dFallback,
  serverWithRuntimeLogs,
} from './wasmRuntime.ts';
import {
  collectExternalLibraryFilesAsync,
  collectWorkspaceProjectBundleAsync,
} from './workspaceDeps.ts';

export interface EvaluateScadParams {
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
  serverContext?: ServerContext;
  onProgress?: ProgressReporter;
}

async function previewExecuteRender(params: {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  overrides: Record<string, CustomizerOverrideValue>;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg';
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<{
  result: WasmRenderResponse;
  mode: '3d' | '2d';
  actualFormat: 'off' | 'stl' | '3mf' | 'svg';
}> {
  if (!params.exportFormat) {
    const rendered = await serverRenderOffWith2dFallback({
      files: params.files,
      entryFile: params.entryFile,
      backend: params.backend,
      overrides: params.overrides,
      libraryFiles: params.libraryFiles,
      projectFonts: params.projectFonts,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    return {
      result: rendered.result,
      mode: rendered.mode,
      actualFormat: rendered.format,
    };
  }

  const fmt = params.exportFormat;
  const flagMap = { off: 'off', stl: 'binstl', '3mf': '3mf', svg: 'svg' } as const;
  const result = await runOpenScad({
    files: params.files,
    entryFile: params.entryFile,
    backend: params.backend,
    args: serverBuildDefineArgs(params.backend, params.overrides),
    overrides: params.overrides,
    libraryFiles: params.libraryFiles,
    projectFonts: params.projectFonts,
    outputs: [{ path: `/out/model.${fmt}`, exportFormat: flagMap[fmt] }],
    timeoutMs: params.timeoutMs,
    supersedeKey: params.supersedeKey,
    requestKey: params.requestKey,
    rpcRequestId: params.rpcRequestId,
  });
  return {
    result,
    mode: fmt === 'svg' ? '2d' : '3d',
    actualFormat: fmt,
  };
}

export async function evaluateScad(params: EvaluateScadParams) {
  const start = performance.now();
  const ctx = params.serverContext ?? getDefaultServerContext();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let sourceCode = params.code ?? '';
  let files: WorkspaceFilePayload[] = [];
  let libraryFiles: WorkspaceFilePayload[] = [];
  let projectFonts: WorkspaceFilePayload[] = [];
  let bundleWarningLogs: LogEntry[] = [];
  let projectId: string | undefined = params.projectId;
  let absEntry: string | undefined;
  let workspaceRoot: string | undefined;
  let localBundle: LocalFileBundle | undefined;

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
    params.onProgress?.(0, 3, 'Preparing OpenSCAD sources');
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
      workspaceRoot = wsBundle.workspaceRoot;
      entryFile = wsBundle.entryFile;
      sourceCode = wsBundle.sourceCode;
      files = wsBundle.files;
      libraryFiles = wsBundle.libraryFiles;
      projectFonts = wsBundle.projectFonts;
      bundleWarningLogs = wsBundle.warnings.map((message) => ({
        severity: 'warning' as const,
        message,
      }));
      displayName = params.displayName || basename(wsBundle.absEntry);
      projectId = ctx.authorizedProjects.register(wsBundle.absEntry);
    } else {
      files = [{ path: entryFile, content: sourceCode, encoding: 'utf8' }];
      const extLibs = await collectExternalLibraryFilesAsync(
        files,
        process.env.OPENSCAD_WORKSPACE_ROOT,
        { logger: ctx.logger }
      );
      libraryFiles = extLibs.libraryFiles;
      bundleWarningLogs = extLibs.warnings.map((message) => ({
        severity: 'warning' as const,
        message,
      }));
    }

    const shouldRecord =
      Boolean(params.recordTrigger) &&
      (!params.exportFormat || params.exportFormat === 'off' || params.exportFormat === 'svg');
    const modelIdentity = computeModelKey({
      filePath: absEntry,
      displayName,
    });

    const parameters = parseCustomizerParameters(sourceCode);
    params.onProgress?.(1, 3, `Rendering ${displayName} via OpenSCAD WASM`);
    const { result, mode, actualFormat } = await previewExecuteRender({
      files,
      entryFile,
      backend,
      overrides,
      libraryFiles,
      projectFonts,
      exportFormat: params.exportFormat,
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    if (bundleWarningLogs.length > 0) {
      result.logs = [...bundleWarningLogs, ...result.logs];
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
          const storeHandle = await ctx.resolveIterationStoreForModelAsync({
            absEntry,
            workspaceRoot,
            modelKey: modelIdentity.modelKey,
            projectId,
            ensureGit: Boolean(absEntry),
          });
          const rec = await storeHandle.store.recordIterationAsync({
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
          // Error iterations are not committed to Git so only real, successful model changes
          // appear in commit history (and active pins remain unconsumed until a valid render lands).
          recordedErrorId = rec.iteration.id;
          const built = await serverBuildTimelineMetadata({
            modelKey: rec.modelKey,
            isInline: rec.isInline,
            absFilePath: absEntry,
            displayName,
            activeIterationId: rec.iteration.id,
            recordedIterations: rec.iterations,
            preloadedLocalBundle: localBundle,
            store: storeHandle.store,
          });
          errorTimeline = built.timeline;
        } catch (storeErr) {
          ctx.logger.warn('Failed to persist error iteration in timeline store', {
            component: 'previewService',
            rpcId: params.rpcRequestId,
            error: storeErr,
          });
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
          parameterState: buildIterationParameterSnapshot(parameters, overrides).parameterState,
          logs: result.logs,
          durationMs,
          depsSha256: result.depsSha256,
          cacheHit: false,
        },
      };
    }

    params.onProgress?.(2, 3, 'Parsing geometry & updating Design History');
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
      // Yield to the event loop before CPU-bound OFF mesh parsing (matches diffService)
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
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
    let resolvedGitHead: ResolvedGitHeadSummary | null = null;
    let activeIterationId: string | undefined;
    let recordedModelKey: string | undefined;
    let recordedStore: ReturnType<ServerContext['getIterationStore']> | undefined;
    let recordedLoadIterationAsync:
      | Awaited<ReturnType<ServerContext['resolveIterationStoreForModelAsync']>>['loadIterationAsync']
      | undefined;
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
        const storeHandle = await ctx.resolveIterationStoreForModelAsync({
          absEntry,
          workspaceRoot,
          modelKey: modelIdentity.modelKey,
          projectId,
          ensureGit: Boolean(absEntry),
        });
        recordedStore = storeHandle.store;
        recordedLoadIterationAsync = storeHandle.loadIterationAsync;
        const rec = await storeHandle.store.recordIterationAsync({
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
        if (storeHandle.isWorkspaceHistory && !rec.deduplicated) {
          const pinCount = rec.iteration.triggeringPinCount ?? 0;
          const pinSuffix =
            pinCount > 0 ? ` (${pinCount} ${pinCount === 1 ? 'pin' : 'pins'})` : '';
          await storeHandle.commitHistoryAsync(
            `openscad(${displayName}): ${rec.iteration.label}${rec.iteration.description ? ` — ${rec.iteration.description}` : ''}${pinSuffix}`,
            rec.modelKey
          );
        }
        recordedModelKey = rec.modelKey;
        activeIterationId = rec.iteration.id;
        activeDescription = rec.iteration.description ?? activeDescription;
        const built = await serverBuildTimelineMetadata({
          modelKey: rec.modelKey,
          isInline: rec.isInline,
          absFilePath: absEntry,
          displayName,
          activeIterationId: rec.iteration.id,
          recordedIterations: rec.iterations,
          preloadedLocalBundle: localBundle,
          store: storeHandle.store,
        });
        timeline = built.timeline;
        resolvedGitHead = built.gitHead;
      } catch (storeErr) {
        ctx.logger.warn('Failed to persist design iteration in timeline store', {
          component: 'previewService',
          rpcId: params.rpcRequestId,
          error: storeErr,
        });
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
        deferredMeshId = ctx.deferredAssets.put(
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
      parameterState: buildIterationParameterSnapshot(parameters, overrides).parameterState,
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
          // Reuse already-resolved Git HEAD source from serverBuildTimelineMetadata (no duplicate git call)
          const inlineSources = resolvedGitHead
            ? { git_head: resolvedGitHead.sourceCode }
            : undefined;
          standaloneTimeline = await serverBuildStandaloneTimelineAsync({
            modelKey: recordedModelKey,
            timeline,
            activeIds: activeIterationId ? [activeIterationId] : [],
            inlineMeshes: activeIterationId ? { [activeIterationId]: fullDataText } : undefined,
            inlineSources,
            store: recordedStore,
            loadIterationAsync: recordedLoadIterationAsync,
          });
          htmlTimeline = {
            ...timeline,
            standaloneEntries: standaloneTimeline,
          };
        }

        const previewHtmlPath = await writeStandalonePreviewHtmlAsync(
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
          absEntry ? dirname(absEntry) : undefined,
          ctx.getViewerHtml
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        ctx.logger.warn('Could not write standalone HTML preview', {
          component: 'previewService',
          rpcId: params.rpcRequestId,
          error: htmlErr,
        });
        summary += `\n(Warning: could not write standalone HTML preview: ${msg})`;
      }
    }

    params.onProgress?.(3, 3, 'Render complete');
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
          text: `OpenSCAD render error (${durationMs} ms, ${NODE_RUNTIME_INFO.label}): ${errText}`,
        },
      ],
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
