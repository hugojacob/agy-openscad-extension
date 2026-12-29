// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { basename } from 'node:path';
import type { RenderBackend, WorkspaceFilePayload } from '../shared/protocol.ts';
import { evaluateScadExport } from './exportService.ts';
import { loadGitRefBundleAsync } from './gitSource.ts';
import { computeModelKey, isValidIterationId, isValidModelKey } from './iterationStore.ts';
import { sanitizeOverrides } from './pathSecurity.ts';
import {
  getDefaultServerContext,
  type ProgressReporter,
  type ServerContext,
} from './serverContext.ts';
import { saveSnapshotPngAsync } from './snapshotStore.ts';
import type { JsonRpcReplySink } from './transport.ts';

export interface RenderActionContext {
  transport: JsonRpcReplySink;
  id: string | number;
  serverContext?: ServerContext;
  onProgress?: ProgressReporter;
}

export function getActionServerContext(ctx: RenderActionContext): ServerContext {
  return ctx.serverContext ?? getDefaultServerContext();
}

export async function handleRenderCancelAction(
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

export async function handleRenderExportAction(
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
    if (projectId || rawModelKey) {
      absEntry = await sctx.resolveAuthorizedEntryPathAsync(rawModelKey || undefined, projectId);
      if (!resolvedModelKey && absEntry) {
        resolvedModelKey = computeModelKey({ filePath: absEntry }).modelKey;
      }
    }

    // Strict session-bound authorization on ALL workspace exports (both overwrite: true and false).
    // Cross-workspace displayName guessing is disabled; unauthorized workspace paths are rejected
    // (or return needsWorkspacePath when requireWorkspace === true).
    if (absEntry && !sctx.authorizedProjects.hasPath(absEntry)) {
      if (overwrite) {
        throw new Error(
          'Overwriting an existing workspace export file requires an authorized workspace session; preview or open the file in this session first.'
        );
      }
      if (args.requireWorkspace === true) {
        const displayName = rawDisplayName || 'model.scad';
        ctx.transport.send({
          jsonrpc: '2.0',
          id: ctx.id,
          result: {
            isError: false,
            content: [
              {
                type: 'text',
                text: `Export requires an authorized workspace session for ${displayName}. Preview or open the .scad file in this session first.`,
              },
            ],
            structuredContent: {
              ok: false,
              needsWorkspacePath: true,
              displayName,
            },
          },
        });
        return;
      }
      throw new Error(
        'Exporting to a workspace directory requires an authorized workspace session; preview or open the file in this session first.'
      );
    }

    const storeHandle = await sctx.resolveIterationStoreForModelAsync({
      absEntry,
      modelKey: resolvedModelKey || undefined,
      projectId,
      ensureGit: false,
    });

    const requestedFormat = args.exportFormat ?? args.format ?? 'stl';
    const backend: RenderBackend = args.backend === 'cgal' ? 'cgal' : 'manifold';
    let effectiveOverrides = sanitizeOverrides(args.overrides);
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;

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
        const exportFiles =
          loaded.files.length > 0
            ? loaded.files
            : loaded.sourceCode
              ? [{ path: loaded.entryFile || 'main.scad', content: loaded.sourceCode, encoding: 'utf8' as const }]
              : [];
        overrideFiles = { entryFile: loaded.entryFile, files: exportFiles };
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

export async function handleRenderSaveSnapshotAction(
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
