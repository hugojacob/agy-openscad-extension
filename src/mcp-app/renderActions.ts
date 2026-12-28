// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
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
import { loadGitRefBundleAsync, readFileAtGitRefAsync } from './gitSource.ts';
import {
  computeModelKey,
  isValidModelKey,
  type ExternalIterationFileRef,
} from './iterationStore.ts';
import {
  resolveContainedTargetPath,
  writeFileAtomicSafeAsync,
} from './pathSecurity.ts';
import {
  getActionServerContext,
  handleRenderCancelAction,
  handleRenderExportAction,
  handleRenderSaveSnapshotAction,
  type RenderActionContext,
} from './renderActionsExport.ts';
import type { ServerContext } from './serverContext.ts';
import { computeDepsSha256 } from './wasmEngine.ts';
import {
  serverBuildTimelineMetadata,
  serverIsValidIterationId,
} from './wasmRuntime.ts';
import {
  collectWorkspaceProjectBundleAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';
import { hydrateExternalIterationFilesFromGitAsync } from './workspaceHistoryGit.ts';

export type { RenderActionContext };

const RENDER_ACTIONS_MAX_DIFF_CONTEXT_IDS = 16;

function assertWorkspaceMutationAuthorized(params: {
  sctx: ServerContext;
  actionName: string;
  modelKey: string;
  projectId?: string;
  absEntry?: string;
  isWorkspaceBacked: boolean;
}): void {
  if (!params.isWorkspaceBacked) {
    return;
  }
  const { sctx, projectId, absEntry } = params;
  if (projectId) {
    const projPath = sctx.authorizedProjects.get(projectId);
    if (!projPath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }
    const expectedKey = computeModelKey({ filePath: projPath }).modelKey;
    if (expectedKey !== params.modelKey) {
      throw new Error(`projectId "${projectId}" does not match modelKey "${params.modelKey}".`);
    }
    return;
  }
  if (absEntry && sctx.authorizedProjects.hasPath(absEntry)) {
    return;
  }
  throw new Error(
    `Action "${params.actionName}" on a workspace-backed model requires an authorized workspace session; preview or open the file in this session first.`
  );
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
      absEntry = await sctx.resolveAuthorizedEntryPathAsync(rawModelKey || undefined, projectId);
      const identity = computeModelKey({ filePath: absEntry, displayName: rawDisplayName });
      modelKey = identity.modelKey;
      isInline = false;
      displayName = identity.displayName;
    } else if (rawModelKey) {
      if (!isValidModelKey(rawModelKey)) {
        throw new Error(`Invalid modelKey: "${rawModelKey}"`);
      }
      modelKey = rawModelKey;
      absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, undefined);
    } else {
      const matched = rawDisplayName
        ? await sctx.findModelAcrossStoresAsync(
            rawDisplayName,
            typeof args.code === 'string' ? args.code : undefined,
            { allowActiveWorkspaceNameFallback: true }
          )
        : null;
      if (matched) {
        modelKey = matched.model.modelKey;
        matchedWorkspaceRoot = matched.workspaceRoot;
        isInline = matched.model.isInline;
        displayName = matched.model.displayName || rawDisplayName?.trim() || 'model.scad';
        absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, undefined);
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
      const info = await store.getModelInfoAsync(modelKey);
      isInline = info ? info.isInline : !absEntry;
      displayName = rawDisplayName?.trim() || info?.displayName || 'model.scad';
    }

    const canMutateHistory = Boolean(
      projectId ||
        (!storeHandle.isWorkspaceHistory && isInline) ||
        (absEntry && sctx.authorizedProjects.hasPath(absEntry))
    );

    const { timeline } = await serverBuildTimelineMetadata({
      modelKey,
      isInline,
      absFilePath: absEntry,
      displayName,
      recordedIterations: await store.listIterationsAsync(modelKey),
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
          canMutateHistory,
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

    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
    const initialHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: false,
      allowLegacyMigration: false,
    });
    const initialInfo = await initialHandle.store.getModelInfoAsync(modelKey);
    const isInline = initialInfo ? initialInfo.isInline : !absEntry;

    assertWorkspaceMutationAuthorized({
      sctx,
      actionName: 'migrate_history_metadata',
      modelKey,
      projectId,
      absEntry,
      isWorkspaceBacked: initialHandle.isWorkspaceHistory || !isInline,
    });

    // Authorized workspace model: run full conversion (legacy merge, rekey, v1->v2 upgrade) first
    let activeHandle = initialHandle;
    let convMigrated = 0;
    let convMissing = 0;
    if (initialHandle.isWorkspaceHistory || !isInline) {
      const targetWorkspaceRoot = absEntry ? undefined : initialHandle.workspaceRoot;
      const conv = await sctx.convertModelHistoryAsync({
        absEntry,
        workspaceRoot: targetWorkspaceRoot,
        modelKey,
        projectId,
      });
      if (conv) {
        convMigrated = conv.migratedParamCount;
        convMissing = conv.missingParamCount;
      }
      activeHandle = await sctx.resolveIterationStoreForModelAsync({
        absEntry,
        workspaceRoot: targetWorkspaceRoot,
        modelKey,
        projectId,
        ensureGit: false,
        allowLegacyMigration: false,
      });
    }

    const store = activeHandle.store;
    const info = (await store.getModelInfoAsync(modelKey)) ?? initialInfo;
    const displayName = rawDisplayName?.trim() || info?.displayName || 'model.scad';

    const hydrateFromGitAsync =
      activeHandle.isWorkspaceHistory && activeHandle.workspaceRoot
        ? async (mKey: string, iterId: string, missingFiles: readonly ExternalIterationFileRef[]) => {
            const manifest = await store.getManifestMetaAsync(mKey);
            return hydrateExternalIterationFilesFromGitAsync({
              workspaceRoot: activeHandle.workspaceRoot!,
              modelKey: mKey,
              candidateModelKeys: manifest?.migratedFromModelKeys,
              iterationId: iterId,
              missingFiles,
              logger: sctx.logger,
            });
          }
        : undefined;

    const migration = await store.migrateLegacyParameterMetadata(modelKey, {
      hydrateFromGitAsync,
    });
    if (
      activeHandle.isWorkspaceHistory &&
      (migration.migratedCount > 0 || migration.missingCount > 0)
    ) {
      await activeHandle.commitHistoryAsync(
        `openscad(${displayName}): migrate legacy parameter metadata`,
        modelKey
      );
    }
    const totalMigrated = convMigrated + migration.migratedCount;
    const totalMissing = convMissing + migration.missingCount;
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
              `${totalMigrated} migrated, ${totalMissing} without metadata.`,
          },
        ],
        structuredContent: {
          ok: true,
          modelKey: timeline.modelKey,
          hasGitHead: timeline.hasGitHead,
          isInline: Boolean(timeline.isInline),
          canMutateHistory: true,
          migratedCount: totalMigrated,
          missingCount: totalMissing,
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

    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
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

    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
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
      serverContext: sctx,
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
    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: false,
      allowLegacyMigration: false,
    });
    const store = storeHandle.store;
    const preClearManifest = await store.getManifestMetaAsync(modelKey);
    const modelInfo = preClearManifest
      ? {
          modelKey: preClearManifest.modelKey,
          canonicalId: preClearManifest.canonicalId,
          displayName: preClearManifest.displayName,
          ...(preClearManifest.filePath ? { filePath: preClearManifest.filePath } : {}),
          isInline: preClearManifest.isInline,
        }
      : await store.getModelInfoAsync(modelKey);
    const isWorkspaceBacked = storeHandle.isWorkspaceHistory || Boolean(modelInfo && !modelInfo.isInline);
    assertWorkspaceMutationAuthorized({
      sctx,
      actionName: 'clear_iterations',
      modelKey,
      projectId,
      absEntry,
      isWorkspaceBacked,
    });

    const cleared = await store.clearModelAsync(modelKey);
    if (storeHandle.isWorkspaceHistory) {
      if (cleared) {
        await storeHandle.commitHistoryAsync(`openscad: clear design history (${modelKey.slice(0, 8)})`, modelKey);
      }
      // Mark any pre-existing legacy defaultStore / OS-cache entries (including rekeyed migratedFromModelKeys)
      // as cleared so future previews never resurrect them.
      await sctx.tombstoneClearedLegacyHistoryAsync(
        [modelKey, ...(preClearManifest?.migratedFromModelKeys ?? [])],
        storeHandle.workspaceRoot
      );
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

    // Validate projectId upfront BEFORE touching any workspace history store
    const sessionAbsEntry = projectId
      ? sctx.authorizedProjects.resolveForModel(modelKey, projectId, undefined, {
          requireProjectId: true,
        })
      : undefined;

    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry: sessionAbsEntry,
      modelKey,
      projectId,
      ensureGit: false,
      allowLegacyMigration: false,
    });
    const store = storeHandle.store;

    // Disk-mutating restores MUST resolve via an explicitly authorized session projectId.
    // Inline models have no file on disk and only return source text to the viewer.
    const modelInfo = await store.getModelInfoAsync(modelKey);
    const absEntry = sessionAbsEntry;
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

    const recorded = await store.listIterationsAsync(modelKey);
    const latestRecorded = recorded.length > 0 ? recorded[recorded.length - 1] : undefined;
    const expectedHash = expectedCurrentDepsSha256 || latestRecorded?.depsSha256 || '';
    const legacyEntryName = basename(absEntry);
    const wsRootForRel =
      diskBundle.entryFile !== legacyEntryName || diskBundle.projectFonts.length > 0
        ? await resolveWorkspaceRootAsync(absEntry).catch(() => dirname(absEntry))
        : dirname(absEntry);

    const computeMatchingHashes = (ov: Record<string, ParameterValue>): Set<string> => {
      const hashes = new Set<string>([
        computeDepsSha256({
          entryFile: diskBundle.entryFile,
          files: diskBundle.files,
          libraryFiles: diskBundle.libraryFiles,
          projectFonts: diskBundle.projectFonts,
          overrides: ov,
        }),
        computeDepsSha256({
          entryFile: diskBundle.entryFile,
          files: diskBundle.files,
          overrides: ov,
        }),
      ]);
      // Compatibility with pre-1.11 / 1.10.0 bundles where entryFile was basename(absEntry)
      // and projectFonts were not hashed into depsSha256.
      if (diskBundle.entryFile !== legacyEntryName || diskBundle.projectFonts.length > 0) {
        const entryDirAbs = dirname(absEntry);
        const legacyFiles: WorkspaceFilePayload[] = diskBundle.files.map((f) => {
          const absFile = resolve(wsRootForRel, f.path);
          const relFromEntryDir = relative(entryDirAbs, absFile).replace(/\\/g, '/');
          const mappedPath =
            relFromEntryDir && !relFromEntryDir.startsWith('..') ? relFromEntryDir : f.path;
          return { ...f, path: mappedPath };
        });
        hashes.add(
          computeDepsSha256({
            entryFile: legacyEntryName,
            files: legacyFiles,
            libraryFiles: diskBundle.libraryFiles,
            overrides: ov,
          })
        );
        hashes.add(
          computeDepsSha256({
            entryFile: legacyEntryName,
            files: legacyFiles,
            overrides: ov,
          })
        );
      }
      return hashes;
    };

    const baseHashes = expectedHash ? computeMatchingHashes({}) : new Set<string>();
    let matchesExpected = Boolean(expectedHash) && baseHashes.has(expectedHash);
    if (!matchesExpected && latestRecorded && expectedHash) {
      const latestLoaded = await storeHandle.loadIterationAsync(modelKey, latestRecorded.id);
      if (latestLoaded && Object.keys(latestLoaded.overrides).length > 0) {
        const overrideHashes = computeMatchingHashes(latestLoaded.overrides);
        matchesExpected = overrideHashes.has(expectedHash);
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
    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: false,
      allowLegacyMigration: false,
    });
    const store = storeHandle.store;
    const modelInfo = await store.getModelInfoAsync(modelKey);
    const isWorkspaceBacked = storeHandle.isWorkspaceHistory || Boolean(modelInfo && !modelInfo.isInline);
    assertWorkspaceMutationAuthorized({
      sctx,
      actionName: 'save_pins',
      modelKey,
      projectId,
      absEntry,
      isWorkspaceBacked,
    });
    if (!Array.isArray(args.pins)) {
      throw new Error('Missing required pins array for save_pins.');
    }

    const saved = await store.savePinsAsync(modelKey, args.pins);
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

    const absEntry = await sctx.resolveAuthorizedEntryPathAsync(modelKey, projectId);
    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey,
      projectId,
      ensureGit: false,
      allowLegacyMigration: false,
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
      } else {
        sctx.logger.debug('Skipped Git HEAD source for iteration diff context', {
          component: 'renderActions',
          absEntry,
          ref,
          reason: gitRes.reason,
        });
      }
    }

    const diffs = await store.getDiffContextAsync(modelKey, uniqueIds, {
      targetIterationId,
      externalSources,
      maxCharsPerDiff: maxChars,
      loadIterationAsync: storeHandle.loadIterationAsync,
    });

    let resolvedTargetId = targetIterationId ?? '';
    let resolvedTargetLabel = diffs[0]?.targetLabel ?? '';
    if (!resolvedTargetId || !resolvedTargetLabel) {
      const recorded = await store.listIterationsAsync(modelKey);
      if (!resolvedTargetId) {
        resolvedTargetId = recorded.length > 0 ? recorded[recorded.length - 1].id : '';
      }
      if (!resolvedTargetLabel) {
        resolvedTargetLabel =
          resolvedTargetId === 'git_head'
            ? externalSources.git_head?.label ?? 'HEAD'
            : recorded.find((r) => r.id === resolvedTargetId)?.label ?? 'latest';
      }
    }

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
