// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import {
  buildIterationParameterSnapshot,
  isDiffableIteration,
} from '../shared/iterationHistory.ts';
import {
  normalizeVirtualPath,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type {
  DiffComputationMode,
  ParameterValue,
  RenderBackend,
  ThreeWayDiffPayload,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import {
  MAX_INLINE_MESH_BYTES,
  serverApplyDiffInlineBudget,
  serverMakeDiffDeferredKey,
} from './deferredAssets.ts';
import { serverExecuteDiffComputation, serverLoadIterationOperand } from './diffService.ts';
import { evaluateScadExport } from './exportService.ts';
import { loadGitRefBundleAsync, readFileAtGitRefAsync } from './gitSource.ts';
import { computeModelKey, isValidIterationId, isValidModelKey } from './iterationStore.ts';
import {
  resolveContainedTargetPath,
  sanitizeOverrides,
  writeFileAtomicSafeAsync,
} from './pathSecurity.ts';
import {
  getDefaultServerContext,
  type ProgressReporter,
  type ServerContext,
} from './serverContext.ts';
import { saveSnapshotPngAsync } from './snapshotStore.ts';
import type { JsonRpcTransport } from './transport.ts';
import { computeDepsSha256 } from './wasmEngine.ts';
import {
  serverBuildTimelineMetadata,
  serverIsValidIterationId,
} from './wasmRuntime.ts';
import {
  collectWorkspaceProjectBundleAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';

const RENDER_ACTIONS_MAX_DIFF_CONTEXT_IDS = 16;

export interface RenderActionContext {
  transport: JsonRpcTransport;
  id: string | number;
  serverContext?: ServerContext;
  onProgress?: ProgressReporter;
}

function getActionServerContext(ctx: RenderActionContext): ServerContext {
  return ctx.serverContext ?? getDefaultServerContext();
}

async function handleRenderCancelAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  const sctx = getActionServerContext(ctx);
  const reqKey = typeof args.requestKey === 'string' ? args.requestKey : undefined;
  const pool = sctx.getWasmPoolIfInitialized();
  const cancelledCount = pool ? pool.cancel(reqKey) : 0;
  ctx.transport.send({
    jsonrpc: '2.0',
    id: ctx.id,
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
}

async function handleRenderExportAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    if (args.outputPath !== undefined) {
      ctx.transport.sendToolError(
        ctx.id,
        'Custom outputPath arguments are not allowed on render_scad export; output filename is derived from the authorized .scad file.'
      );
      return;
    }

    const sctx = getActionServerContext(ctx);
    const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
    const rawModelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
    const rawDisplayName = typeof args.displayName === 'string' ? args.displayName.trim() : '';
    const rawCode = typeof args.code === 'string' ? args.code : undefined;
    const rawIterationId = typeof args.iterationId === 'string' ? args.iterationId.trim() : '';
    const rawVersionLabel =
      typeof args.versionLabel === 'string' ? args.versionLabel.trim() : '';

    const overwrite = args.overwrite === true;
    let absEntry: string | undefined;
    let resolvedModelKey = rawModelKey && isValidModelKey(rawModelKey) ? rawModelKey : '';
    let matchedWorkspaceRoot: string | undefined;
    if (projectId || rawModelKey) {
      absEntry = sctx.resolveAuthorizedEntryPath(rawModelKey || undefined, projectId);
      if (!resolvedModelKey && absEntry) {
        resolvedModelKey = computeModelKey({ filePath: absEntry }).modelKey;
      }
    } else if (rawDisplayName && !overwrite) {
      const matched = sctx.findModelAcrossStores(rawDisplayName, rawCode, {
        requireSourceMatch: true,
      });
      if (matched) {
        resolvedModelKey = matched.model.modelKey;
        matchedWorkspaceRoot = matched.workspaceRoot;
        absEntry =
          sctx.resolveAuthorizedEntryPath(matched.model.modelKey, undefined) ??
          matched.model.filePath;
      }
    }

    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      workspaceRoot: matchedWorkspaceRoot,
      modelKey: resolvedModelKey || undefined,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;

    const requestedFormat = args.exportFormat ?? args.format ?? 'stl';
    const backend: RenderBackend = args.backend === 'cgal' ? 'cgal' : 'manifold';
    let effectiveOverrides = sanitizeOverrides(args.overrides);
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;

    if (absEntry && overwrite && !sctx.authorizedProjects.hasPath(absEntry)) {
      throw new Error(
        'Overwriting an existing workspace export file requires an authorized workspace session; preview or open the file in this session first.'
      );
    }

    let overrideFiles: { entryFile: string; files: WorkspaceFilePayload[] } | undefined;
    let exportVersionLabel: string | undefined = rawVersionLabel || undefined;

    if (rawIterationId) {
      if (rawIterationId === 'git_head') {
        if (!absEntry) {
          throw new Error(
            'Cannot export Git HEAD without an authorized workspace .scad file.'
          );
        }
        const gitRef =
          typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : 'HEAD';
        const gitBundle = await loadGitRefBundleAsync(absEntry, gitRef);
        if (!gitBundle.ok) {
          throw new Error(gitBundle.reason);
        }
        overrideFiles = { entryFile: gitBundle.entryFile, files: gitBundle.files };
        exportVersionLabel = rawVersionLabel || gitBundle.label;
      } else {
        if (!isValidIterationId(rawIterationId)) {
          throw new Error(`Invalid iterationId: "${rawIterationId}"`);
        }
        if (!resolvedModelKey) {
          throw new Error(
            `Cannot resolve iteration "${rawIterationId}" without a valid modelKey or authorized projectId.`
          );
        }
        const loaded = await storeHandle.loadIterationAsync(resolvedModelKey, rawIterationId);
        if (!loaded) {
          throw new Error(
            `Iteration "${rawIterationId}" not found for model "${resolvedModelKey}".`
          );
        }
        overrideFiles = { entryFile: loaded.entryFile, files: loaded.files };
        exportVersionLabel = rawVersionLabel || loaded.summary.label;
        if (
          Object.keys(effectiveOverrides).length === 0 &&
          loaded.overrides &&
          Object.keys(loaded.overrides).length > 0
        ) {
          effectiveOverrides = loaded.overrides;
        }
      }
    }

    if (absEntry) {
      const exportResult = await evaluateScadExport({
        filePath: absEntry,
        format: requestedFormat,
        versionLabel: exportVersionLabel,
        overrideFiles,
        overwrite,
        backend,
        overrides: effectiveOverrides,
        timeoutMs,
        rpcRequestId: ctx.id,
        serverContext: sctx,
        onProgress: ctx.onProgress,
        registerAuthorizedProject: false,
      });
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
        result: {
          ...exportResult,
          structuredContent: {
            ...exportResult.structuredContent,
            savedToWorkspace: true,
          },
        },
      });
      return;
    }

    if (args.requireWorkspace === true) {
      const name = rawDisplayName || 'model.scad';
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
        result: {
          isError: false,
          content: [
            {
              type: 'text',
              text: `Workspace path for ${name} is not yet authorized in this session; ask the agent to call export_openscad.`,
            },
          ],
          structuredContent: {
            ok: false,
            needsWorkspacePath: true,
            displayName: name,
          },
        },
      });
      return;
    }

    if (overrideFiles || (rawCode && rawCode.trim().length > 0)) {
      const exportResult = await evaluateScadExport({
        code: rawCode,
        displayName: rawDisplayName || 'model.scad',
        format: requestedFormat,
        versionLabel: exportVersionLabel,
        overrideFiles,
        overwrite,
        backend,
        overrides: effectiveOverrides,
        timeoutMs,
        rpcRequestId: ctx.id,
        serverContext: sctx,
        onProgress: ctx.onProgress,
      });
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
        result: {
          ...exportResult,
          structuredContent: {
            ...exportResult.structuredContent,
            savedToWorkspace: false,
          },
        },
      });
      return;
    }

    ctx.transport.sendToolError(
      ctx.id,
      'No authorized .scad file or inline source code is available to export.'
    );
  } catch (exportErr) {
    ctx.transport.sendToolError(
      ctx.id,
      exportErr instanceof Error ? exportErr.message : String(exportErr)
    );
  }
}

async function handleRenderSaveSnapshotAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    if (typeof args.pngBase64 !== 'string') {
      throw new Error('Missing required pngBase64 string for save_snapshot.');
    }
    const sctx = getActionServerContext(ctx);
    const projPath =
      typeof args.projectId === 'string'
        ? sctx.authorizedProjects.get(args.projectId)
        : undefined;
    const snapDisplayName =
      typeof args.displayName === 'string' && args.displayName.trim()
        ? args.displayName.trim()
        : projPath
          ? basename(projPath)
          : 'model.scad';

    const saved = await saveSnapshotPngAsync({
      pngBase64: args.pngBase64,
      displayName: snapDisplayName,
      iterationLabel:
        typeof args.iterationLabel === 'string' ? args.iterationLabel : undefined,
    });
    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
}

async function handleRenderListIterationsAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
    const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
    const rawModelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
    const rawDisplayName = typeof args.displayName === 'string' ? args.displayName : undefined;
    const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';

    let modelKey = '';
    let absEntry: string | undefined;
    let matchedWorkspaceRoot: string | undefined;
    let isInline = true;
    let displayName = rawDisplayName?.trim() || 'model.scad';

    if (projectId) {
      absEntry = sctx.resolveAuthorizedEntryPath(rawModelKey || undefined, projectId);
      const identity = computeModelKey({ filePath: absEntry, displayName: rawDisplayName });
      modelKey = identity.modelKey;
      isInline = false;
      displayName = identity.displayName;
    } else if (rawModelKey) {
      if (!isValidModelKey(rawModelKey)) {
        throw new Error(`Invalid modelKey: "${rawModelKey}"`);
      }
      modelKey = rawModelKey;
      absEntry = sctx.resolveAuthorizedEntryPath(modelKey, undefined);
    } else {
      const matched = rawDisplayName
        ? sctx.findModelAcrossStores(
            rawDisplayName,
            typeof args.code === 'string' ? args.code : undefined,
            { requireSourceMatch: true }
          )
        : null;
      if (matched) {
        modelKey = matched.model.modelKey;
        matchedWorkspaceRoot = matched.workspaceRoot;
        isInline = matched.model.isInline;
        displayName = matched.model.displayName || rawDisplayName?.trim() || 'model.scad';
        absEntry =
          sctx.resolveAuthorizedEntryPath(modelKey, undefined) ?? matched.model.filePath;
      } else {
        const identity = computeModelKey({ displayName: rawDisplayName });
        modelKey = identity.modelKey;
        isInline = true;
        displayName = identity.displayName;
      }
    }

    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      workspaceRoot: matchedWorkspaceRoot,
      modelKey,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;
    if (rawModelKey && !projectId) {
      const info = store.getModelInfo(modelKey);
      isInline = info ? info.isInline : !absEntry;
      displayName = rawDisplayName?.trim() || info?.displayName || 'model.scad';
    }

    const { timeline } = await serverBuildTimelineMetadata({
      modelKey,
      isInline,
      absFilePath: absEntry,
      displayName,
      recordedIterations: store.listIterations(modelKey),
      ref,
      store,
    });

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
          ...(timeline.needsParameterMigration
            ? {
                needsParameterMigration: true,
                legacyMigrationCount: timeline.legacyMigrationCount ?? 0,
              }
            : {}),
        },
      },
    });
  } catch (err) {
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderMigrateHistoryAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
    const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
    const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
    const rawDisplayName = typeof args.displayName === 'string' ? args.displayName : undefined;
    const ref = typeof args.ref === 'string' ? args.ref : 'HEAD';

    if (!modelKey || !isValidModelKey(modelKey)) {
      throw new Error(`Invalid or missing modelKey for migrate_history_metadata: "${modelKey}"`);
    }

    const absEntry = sctx.resolveAuthorizedEntryPath(modelKey, projectId);
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: Boolean(absEntry),
    });
    const store = storeHandle.store;
    const info = store.getModelInfo(modelKey);
    const isInline = info ? info.isInline : !absEntry;
    const displayName = rawDisplayName?.trim() || info?.displayName || 'model.scad';

    const migration = await store.migrateLegacyParameterMetadata(modelKey);
    if (
      storeHandle.isWorkspaceHistory &&
      (migration.migratedCount > 0 || migration.missingCount > 0)
    ) {
      await storeHandle.commitHistoryAsync(
        `openscad(${displayName}): migrate legacy parameter metadata`,
        modelKey
      );
    }
    const { timeline } = await serverBuildTimelineMetadata({
      modelKey,
      isInline,
      absFilePath: absEntry,
      displayName,
      recordedIterations: migration.iterations,
      ref,
      store,
    });

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
      result: {
        isError: false,
        content: [
          {
            type: 'text',
            text:
              `Converted history metadata for ${displayName}: ` +
              `${migration.migratedCount} migrated, ${migration.missingCount} without metadata.`,
          },
        ],
        structuredContent: {
          ok: true,
          modelKey: timeline.modelKey,
          hasGitHead: timeline.hasGitHead,
          isInline: Boolean(timeline.isInline),
          migratedCount: migration.migratedCount,
          missingCount: migration.missingCount,
          totalCount: migration.totalCount,
          needsParameterMigration: false,
          legacyMigrationCount: 0,
          iterations: timeline.iterations,
          persistedPins: timeline.persistedPins ?? [],
        },
      },
    });
  } catch (err) {
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderGetIterationAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  const start = performance.now();
  try {
    const sctx = getActionServerContext(ctx);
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

    const absEntry = sctx.resolveAuthorizedEntryPath(modelKey, projectId);
    const resolvedProjectId = projectId;

    const loaded = await serverLoadIterationOperand({
      modelKey,
      iterationId,
      absEntry,
      ref,
      backend,
      timeoutMs,
      supersedeKey,
      requestKey,
      rpcRequestId: ctx.id,
      serverContext: sctx,
    });

    const durationMs = Math.round(performance.now() - start);
    if (!loaded.ok) {
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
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
      return;
    }

    if (loaded.status === 'error') {
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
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
            parameterState: loaded.parameterState,
            ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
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
      return;
    }

    let dataText: string | undefined = loaded.dataText;
    let meshDeferred = false;
    let deferredMeshId: string | undefined;
    if (dataText !== undefined && Buffer.byteLength(dataText, 'utf8') > MAX_INLINE_MESH_BYTES) {
      const key = loaded.persisted
        ? `iter:${modelKey}:${loaded.iterationId}`
        : serverMakeDiffDeferredKey(dataText, 'git_head');
      deferredMeshId = sctx.deferredAssets.put(
        { mode: loaded.mode, format: loaded.format, dataText },
        key
      );
      dataText = undefined;
      meshDeferred = true;
    }

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
          parameterState: loaded.parameterState,
          ...(loaded.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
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
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderDiffIterationsAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  const start = performance.now();
  try {
    const sctx = getActionServerContext(ctx);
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

    const absEntry = sctx.resolveAuthorizedEntryPath(modelKey, projectId);
    const resolvedProjectId = projectId;

    ctx.onProgress?.(0, 3, `Checking out ${fromIterationId} and ${toIterationId} for diff`);
    const pool = sctx.getWasmPool();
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
        rpcRequestId: ctx.id,
        serverContext: sctx,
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
        rpcRequestId: ctx.id,
        serverContext: sctx,
      }),
    ]);

    if (!fromOp.ok || !toOp.ok) {
      const failed = !fromOp.ok ? fromOp : toOp;
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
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
      return;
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

    ctx.onProgress?.(1, 3, `Computing ${requestedMode} diff ${fromOp.label} → ${toOp.label}`);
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
              ...(fromOp.absEntry ? { absEntry: fromOp.absEntry } : {}),
              ...(fromOp.libraryFiles ? { libraryFiles: fromOp.libraryFiles } : {}),
              ...(fromOp.projectFonts ? { projectFonts: fromOp.projectFonts } : {}),
            },
          }
        : {}),
      ...(toOp.files && toOp.entryFile
        ? {
            afterScad: {
              files: toOp.files,
              entryFile: toOp.entryFile,
              overrides: toOp.overrides,
              ...(toOp.absEntry ? { absEntry: toOp.absEntry } : {}),
              ...(toOp.libraryFiles ? { libraryFiles: toOp.libraryFiles } : {}),
              ...(toOp.projectFonts ? { projectFonts: toOp.projectFonts } : {}),
            },
          }
        : {}),
      backend,
      timeoutMs,
      supersedeKey,
      requestKey,
      rpcRequestId: ctx.id,
    });

    const durationMs = Math.round(performance.now() - start);
    if (!diffComp.ok) {
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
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
      return;
    }

    ctx.onProgress?.(2, 3, 'Packaging diff channels');
    const budget = serverApplyDiffInlineBudget(
      {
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
      },
      sctx.deferredAssets
    );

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
      fromParameters: fromOp.parameters,
      fromOverrides: fromOp.overrides,
      fromParameterState: fromOp.parameterState,
      ...(fromOp.parameterMetadataMissing ? { fromParameterMetadataMissing: true } : {}),
      parameters: toOp.parameters,
      overrides: toOp.overrides,
      parameterState: toOp.parameterState,
      ...(toOp.parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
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

    ctx.onProgress?.(3, 3, 'Iteration diff complete');
    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderClearIterationsAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
    const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
    const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
    if (!isValidModelKey(modelKey)) {
      throw new Error(`Invalid modelKey: "${modelKey}"`);
    }
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      modelKey,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;
    if (projectId) {
      sctx.authorizedProjects.resolveForModel(modelKey, projectId, store);
    }

    const cleared = store.clearModel(modelKey);
    if (cleared && storeHandle.isWorkspaceHistory) {
      await storeHandle.commitHistoryAsync(`openscad: clear design history (${modelKey.slice(0, 8)})`, modelKey);
    }
    sctx.deferredAssets.evictModel(modelKey);

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderRestoreIterationAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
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

    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      modelKey,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;

    // Disk-mutating restores MUST resolve via an explicitly authorized session projectId.
    // Inline models have no file on disk and only return source text to the viewer.
    const modelInfo = store.getModelInfo(modelKey);
    const absEntry = sctx.authorizedProjects.resolveForModel(modelKey, projectId, store, {
      requireProjectId: true,
    });
    if (!absEntry && modelInfo && !modelInfo.isInline) {
      throw new Error(
        'Restoring a workspace file iteration requires an authorized session projectId; preview or re-open the file in this session first.'
      );
    }

    let targetSource = '';
    let targetLabel = iterationId;
    let targetDepsSha256 = '';
    let targetEntryFile = absEntry ? basename(absEntry) : 'main.scad';
    let targetFiles: WorkspaceFilePayload[] = [];
    let targetOverrides: Record<string, ParameterValue> = {};
    let targetParameterState: Record<string, ParameterValue> = {};

    if (iterationId === 'git_head') {
      if (!absEntry) {
        throw new Error(
          'Cannot restore git_head without an authorized workspace session projectId.'
        );
      }
      ctx.onProgress?.(0, 3, `Loading Git ${ref} revision and dependencies`);
      const gitBundle = await loadGitRefBundleAsync(absEntry, ref);
      if (!gitBundle.ok) {
        throw new Error(gitBundle.reason);
      }
      targetSource = gitBundle.content;
      targetLabel = gitBundle.ref === 'HEAD' ? 'HEAD' : gitBundle.ref;
      targetEntryFile = gitBundle.entryFile;
      targetFiles = gitBundle.files;
      targetDepsSha256 = computeDepsSha256({
        entryFile: gitBundle.entryFile,
        files: gitBundle.files,
        libraryFiles: gitBundle.libraryFiles,
        projectFonts: gitBundle.projectFonts,
        overrides: {},
      });
      targetParameterState = buildIterationParameterSnapshot(
        parseCustomizerParameters(targetSource),
        {}
      ).parameterState;
    } else {
      const loaded = await storeHandle.loadIterationAsync(modelKey, iterationId);
      if (!loaded) {
        throw new Error(`Iteration "${iterationId}" not found for model "${modelKey}".`);
      }
      targetSource = loaded.sourceCode;
      targetLabel = loaded.summary.label;
      targetDepsSha256 = loaded.summary.depsSha256;
      targetEntryFile = loaded.entryFile || targetEntryFile;
      targetFiles =
        loaded.files.length > 0
          ? loaded.files
          : [{ path: targetEntryFile, content: targetSource, encoding: 'utf8' }];
      targetOverrides = { ...loaded.overrides };
      targetParameterState = { ...loaded.parameterState };
    }

    if (!absEntry) {
      const message = `Restored ${targetLabel} inline snippet source in viewer.`;
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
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
            restoredFiles: [targetEntryFile],
            restoredFileCount: 1,
            overrides: targetOverrides,
            parameterState: targetParameterState,
            iterationId,
            label: targetLabel,
            message,
          },
        },
      });
      return;
    }

    // Check disk drift guard across the full workspace dependency bundle unless force === true
    const diskBundle = await collectWorkspaceProjectBundleAsync(absEntry, {
      logger: sctx.logger,
    });
    const currentDiskDepsSha256 = computeDepsSha256({
      entryFile: diskBundle.entryFile,
      files: diskBundle.files,
      libraryFiles: diskBundle.libraryFiles,
      projectFonts: diskBundle.projectFonts,
      overrides: {},
    });
    const currentDiskBaseSha256 = computeDepsSha256({
      entryFile: diskBundle.entryFile,
      files: diskBundle.files,
      overrides: {},
    });

    const recorded = store.listIterations(modelKey);
    const latestRecorded = recorded.length > 0 ? recorded[recorded.length - 1] : undefined;
    const expectedHash = expectedCurrentDepsSha256 || latestRecorded?.depsSha256 || '';

    let matchesExpected =
      Boolean(expectedHash) &&
      (currentDiskDepsSha256 === expectedHash || currentDiskBaseSha256 === expectedHash);
    if (!matchesExpected && latestRecorded && expectedHash) {
      const latestLoaded = store.getIteration(modelKey, latestRecorded.id);
      if (latestLoaded && Object.keys(latestLoaded.overrides).length > 0) {
        const withOverridesHash = computeDepsSha256({
          entryFile: diskBundle.entryFile,
          files: diskBundle.files,
          libraryFiles: diskBundle.libraryFiles,
          projectFonts: diskBundle.projectFonts,
          overrides: latestLoaded.overrides,
        });
        const withOverridesBaseHash = computeDepsSha256({
          entryFile: diskBundle.entryFile,
          files: diskBundle.files,
          overrides: latestLoaded.overrides,
        });
        matchesExpected =
          withOverridesHash === expectedHash || withOverridesBaseHash === expectedHash;
      }
    }

    const driftDetected = Boolean(expectedHash) && !matchesExpected;

    if (driftDetected && !force) {
      const message =
        'Workspace files have changed on disk since the last recorded iteration. Confirm force restore to overwrite.';
      ctx.transport.send({
        jsonrpc: '2.0',
        id: ctx.id,
        result: {
          isError: false,
          content: [{ type: 'text', text: message }],
          structuredContent: {
            ok: true,
            restored: false,
            driftDetected: true,
            currentDepsSha256: currentDiskDepsSha256,
            sourceCode: targetSource,
            overrides: targetOverrides,
            parameterState: targetParameterState,
            iterationId,
            label: targetLabel,
            message,
          },
        },
      });
      return;
    }

    // Resolve canonical workspace root and validate every target file BEFORE writing any file
    const workspaceRoot = await resolveWorkspaceRootAsync(absEntry);
    const realWorkspaceRoot = await realpath(workspaceRoot);
    const realEntryDir = await realpath(dirname(absEntry));
    const normTargetEntry = normalizeVirtualPath(targetEntryFile);

    interface ValidatedCheckoutFile {
      virtualPath: string;
      canonicalTarget: string;
      matchedRealRoot: string;
      data: string | Buffer;
    }

    const validatedWrites: ValidatedCheckoutFile[] = [];
    const seenTargets = new Set<string>();
    const filesToCheckout =
      targetFiles.length > 0
        ? targetFiles
        : [{ path: targetEntryFile, content: targetSource, encoding: 'utf8' as const }];

    for (const file of filesToCheckout) {
      const safeRel = normalizeVirtualPath(file.path);
      if (!safeRel) {
        throw new Error(`Refusing to restore invalid archive file path: "${file.path}"`);
      }

      // If this entry matches the main entry file (even if archived before workspace-root layout),
      // map it to absEntry; otherwise resolve relative to the workspace root (or entry dir for legacy flat bundles).
      const isEntryFile =
        safeRel === normTargetEntry ||
        safeRel === diskBundle.entryFile ||
        (filesToCheckout.length === 1 && safeRel === basename(absEntry));
      const candidateRaw = isEntryFile
        ? absEntry
        : diskBundle.entryFile.includes('/') && !normTargetEntry?.includes('/')
          ? resolve(realEntryDir, safeRel)
          : resolve(realWorkspaceRoot, safeRel);

      const { canonicalTarget, matchedRealRoot } = resolveContainedTargetPath({
        candidateRaw,
        allowedRealRoots: [realWorkspaceRoot],
        label: `restored workspace file "${safeRel}"`,
        outsideErrorMessage: `Refusing to restore "${safeRel}" outside authorized workspace root (${realWorkspaceRoot}).`,
      });

      if (seenTargets.has(canonicalTarget)) {
        continue;
      }
      seenTargets.add(canonicalTarget);

      const data: string | Buffer =
        file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content;
      validatedWrites.push({
        virtualPath: safeRel,
        canonicalTarget,
        matchedRealRoot,
        data,
      });
    }

    // Write every validated file atomically with progress reporting
    const totalWrites = validatedWrites.length;
    for (let i = 0; i < totalWrites; i++) {
      const item = validatedWrites[i];
      ctx.onProgress?.(i + 1, totalWrites, `Checking out ${targetLabel}: ${item.virtualPath}`);
      await mkdir(dirname(item.canonicalTarget), { recursive: true });
      await writeFileAtomicSafeAsync(item.canonicalTarget, item.data, {
        matchedRealRoot: item.matchedRealRoot,
        label: `restored file ${item.virtualPath}`,
        tempPrefix: 'openscad-restore',
      });
    }

    const restoredBundle = await collectWorkspaceProjectBundleAsync(absEntry, {
      logger: sctx.logger,
    });
    const restoredDepsSha256 = computeDepsSha256({
      entryFile: restoredBundle.entryFile,
      files: restoredBundle.files,
      libraryFiles: restoredBundle.libraryFiles,
      projectFonts: restoredBundle.projectFonts,
      overrides: targetOverrides,
    });
    const restoredFiles = validatedWrites.map((w) => w.virtualPath).sort();
    const depCount = Math.max(0, restoredFiles.length - 1);
    const message =
      depCount > 0
        ? `Checked out ${basename(absEntry)} to ${targetLabel} (${restoredFiles.length} files including ${depCount} ${depCount === 1 ? 'dependency' : 'dependencies'}).`
        : `Checked out ${basename(absEntry)} to ${targetLabel}.`;

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
      result: {
        isError: false,
        content: [{ type: 'text', text: message }],
        structuredContent: {
          ok: true,
          restored: true,
          driftDetected: false,
          currentDepsSha256: restoredDepsSha256,
          sourceCode: targetSource,
          restoredFiles,
          restoredFileCount: restoredFiles.length,
          overrides: targetOverrides,
          parameterState: targetParameterState,
          iterationId,
          label: targetLabel,
          message,
        },
      },
    });
  } catch (err) {
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderSavePinsAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
    const modelKey = typeof args.modelKey === 'string' ? args.modelKey.trim() : '';
    const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
    if (!isValidModelKey(modelKey)) {
      throw new Error(`Invalid modelKey: "${modelKey}"`);
    }
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      modelKey,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;
    if (projectId) {
      sctx.authorizedProjects.resolveForModel(modelKey, projectId, store);
    }
    if (!Array.isArray(args.pins)) {
      throw new Error('Missing required pins array for save_pins.');
    }

    const saved = store.savePins(modelKey, args.pins);
    // Keep pins.json as an untracked local draft (excluded via .git/info/exclude);
    // active pins are snapshotted into the next model-changing iteration's bundle as triggeringPins.
    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

async function handleRenderDiffContextAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<void> {
  try {
    const sctx = getActionServerContext(ctx);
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

    const absEntry = sctx.resolveAuthorizedEntryPath(modelKey, projectId);
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: false,
    });
    const store = storeHandle.store;
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of args.iterationIds) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed) || !serverIsValidIterationId(trimmed)) continue;
      seen.add(trimmed);
      uniqueIds.push(trimmed);
      if (uniqueIds.length >= RENDER_ACTIONS_MAX_DIFF_CONTEXT_IDS) break;
    }

    const externalSources: Record<string, { label: string; sourceCode: string }> = {};
    if (absEntry && (seen.has('git_head') || targetIterationId === 'git_head')) {
      const gitRes = await readFileAtGitRefAsync(absEntry, ref);
      if (gitRes.ok) {
        externalSources.git_head = {
          label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
          sourceCode: gitRes.content,
        };
      }
    }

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

    ctx.transport.send({
      jsonrpc: '2.0',
      id: ctx.id,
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
    ctx.transport.sendToolError(ctx.id, err instanceof Error ? err.message : String(err));
  }
}

export async function dispatchRenderScadAction(
  ctx: RenderActionContext,
  args: Record<string, unknown>
): Promise<boolean> {
  if (args.filePath !== undefined) {
    ctx.transport.sendToolError(
      ctx.id,
      'Raw filePath arguments are not allowed on render_scad; pass an authorized projectId instead.'
    );
    return true;
  }

  const action = typeof args.action === 'string' ? args.action : undefined;

  switch (action) {
    case 'cancel':
      await handleRenderCancelAction(ctx, args);
      return true;
    case 'export':
      await handleRenderExportAction(ctx, args);
      return true;
    case 'save_snapshot':
      await handleRenderSaveSnapshotAction(ctx, args);
      return true;
    case 'list_iterations':
      await handleRenderListIterationsAction(ctx, args);
      return true;
    case 'migrate_history_metadata':
      await handleRenderMigrateHistoryAction(ctx, args);
      return true;
    case 'get_iteration':
      await handleRenderGetIterationAction(ctx, args);
      return true;
    case 'diff_iterations':
      await handleRenderDiffIterationsAction(ctx, args);
      return true;
    case 'clear_iterations':
      await handleRenderClearIterationsAction(ctx, args);
      return true;
    case 'restore_iteration':
      await handleRenderRestoreIterationAction(ctx, args);
      return true;
    case 'save_pins':
      await handleRenderSavePinsAction(ctx, args);
      return true;
    case 'get_iteration_diff_context':
      await handleRenderDiffContextAction(ctx, args);
      return true;
    case undefined:
    case 'render':
      return false;
    default:
      ctx.transport.sendToolError(ctx.id, `Unknown render_scad action: "${action}"`);
      return true;
  }
}
