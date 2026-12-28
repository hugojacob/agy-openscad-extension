// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  STANDALONE_MAX_ITERATIONS,
  canDiffIterationPair,
  normalizeIterationDescription,
  resolveNextTimelineSelection,
  type TimelineSelection,
} from '../../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../../shared/openscadParser.ts';
import type {
  DiffComputationMode,
  IterationSummary,
  ParameterValue,
} from '../../shared/protocol.ts';
import type { SpatialPin } from '../../shared/spatialPins.ts';
import { vdom } from './viewerDom.ts';
import {
  getActiveIterationSummary,
  getLatestTimelineIteration,
  getSupersedeKey,
  isViewingHistoricalIteration,
  renderConsoleLogs,
  rpcRequest,
  setSpinner,
  showActionToast,
  showEmptyState,
  vhooks,
  vstate,
} from './viewerState.ts';
import {
  cacheViewerDiffPayload,
  cacheViewerIterationPayload,
  cacheViewerMesh,
  clearViewerRevisionCaches,
  getCachedViewerDiffPayload,
  getCachedViewerIterationPayload,
  getCachedViewerMesh,
  getNormalizedSelectionIndices,
  getRestorableIteration,
  setHistoryDrawerOpen,
  updateHudChangeDescription,
} from './viewerTimelineCache.ts';
import { previewInstantDragOverlay, renderTimelineBar } from './viewerTimelineRender.ts';
import type { CustomizerRenderDiffContext, RenderPayload } from './viewerTypes.ts';

export function commitTimelineSelection(sel: TimelineSelection): void {
  const { fromIdx, toIdx } = getNormalizedSelectionIndices(sel);
  const fromIter = vstate.timelineIterations[fromIdx];
  const toIter = vstate.timelineIterations[toIdx];
  if (!fromIter || !toIter) return;

  vstate.timelineSelection = { fromId: fromIter.id, toId: toIter.id };
  vstate.pendingNewIterationId = null;
  vstate.restoreDriftPendingIterId = null;
  renderTimelineBar(false);

  if (fromIter.id === toIter.id) {
    void loadIterationById(toIter.id, true);
    return;
  }
  if (!canDiffIterationPair(fromIter, toIter)) {
    vstate.timelineSelection = { fromId: toIter.id, toId: toIter.id };
    renderTimelineBar(false);
    void loadIterationById(toIter.id, true);
    return;
  }
  void loadIterationDiff(fromIter.id, toIter.id, 'csg3', true);
}

export async function loadIterationById(iterId: string, preserveCamera: boolean): Promise<void> {
  const iter = vstate.timelineIterations.find((it) => it.id === iterId);
  if (!iter) return;

  if (vstate.isStandaloneMode) {
    const entry = vstate.standaloneTimelineMap.get(iterId);
    if (!entry) return;
    vstate.activeIterationId = entry.id;
    vstate.activeDiffRangeLabel = null;
    const entryMissingMeta = Boolean(
      entry.parameterMetadataMissing ||
        (entry.parameters === undefined &&
          (typeof entry.sourceCode !== 'string' || entry.sourceCode.trim().length === 0) &&
          entry.parameterState === undefined)
    );
    const entryParams =
      entry.parameters ??
      (typeof entry.sourceCode === 'string' && entry.sourceCode.trim().length > 0
        ? parseCustomizerParameters(entry.sourceCode)
        : []);
    const entryOverrides = entry.overrides ?? {};
    if (entry.status === 'error') {
      vhooks.exitDiffMode(false);
      vstate.activeSingleDescription = entry.description ?? null;
      renderConsoleLogs(entry.logs ?? [], entry.errorSummary || 'Render failed');
      vdom.hudFile.textContent = `${vstate.currentDisplayName} (${entry.label} · Error)`;
      vdom.hudStats.textContent = `Error (${entry.label})`;
      updateHudChangeDescription();
      vstate.customizerSchemaKey = '';
      vhooks.renderCustomizerUI(
        entryParams,
        entryOverrides,
        entryMissingMeta ? undefined : buildPreviousIterationDiffContext(entry.id),
        { missingMetadata: entryMissingMeta, versionLabel: entry.label }
      );
      showEmptyState(`Failed Iteration (${entry.label})`, entry.errorSummary || 'OpenSCAD render failed.');
      vhooks.rebuildPinMarkers();
      vhooks.updateHistoricalCustomizerGuard();
      return;
    }
    if (entry.dataText) {
      vhooks.applyRenderResult(
        {
          ok: true,
          mode: entry.mode,
          format: entry.mode === '2d' ? 'svg' : 'off',
          displayName: entry.displayName || vstate.currentDisplayName,
          description: entry.description,
          sourceCode: entry.sourceCode,
          dataText: entry.dataText,
          parameters: entryMissingMeta ? undefined : entryParams,
          overrides: entryOverrides,
          parameterState: entry.parameterState,
          ...(entryMissingMeta ? { parameterMetadataMissing: true } : {}),
          logs: entry.logs ?? [],
          durationMs: 0,
          depsSha256: entry.depsSha256,
          iterationId: entry.id,
          modelKey: vstate.currentModelKey ?? undefined,
        },
        preserveCamera,
        false
      );
    }
    return;
  }

  if (!vstate.currentModelKey) return;
  const cachedPayload = getCachedViewerIterationPayload(vstate.currentModelKey, iterId, iter.depsSha256);
  if (cachedPayload) {
    vstate.renderGeneration++;
    setSpinner(false);
    setCheckoutProgressBanner(false, undefined, undefined, false);
    vstate.activeIterationId = iterId;
    vstate.activeDiffRangeLabel = null;
    vhooks.applyRenderResult(cachedPayload, preserveCamera, false);
    return;
  }

  const gen = ++vstate.renderGeneration;
  const reqKey = `iter_${gen}`;
  vstate.activeRequestKey = reqKey;
  setCheckoutProgressBanner(
    true,
    iter.label,
    `Checking out ${iter.label} and its dependencies…`,
    false
  );
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'get_iteration',
        modelKey: vstate.currentModelKey,
        iterationId: iterId,
        projectId: vstate.currentProjectId ?? undefined,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('timeline'),
      },
    });
    if (gen !== vstate.renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      cacheViewerIterationPayload(vstate.currentModelKey, iterId, iter.depsSha256, sc);
      vstate.activeIterationId = iterId;
      vstate.activeDiffRangeLabel = null;
      vhooks.applyRenderResult(sc, preserveCamera, false);
    } else {
      setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    setCheckoutProgressBanner(false, undefined, undefined, false);
    vstate.activeIterationId = iterId;
    vstate.activeDiffRangeLabel = null;
    vstate.customizerSchemaKey = '';
    vhooks.renderCustomizerUI([], {}, undefined, { missingMetadata: true, versionLabel: iter.label });
    showEmptyState('Iteration Load Error', err instanceof Error ? err.message : String(err));
  }
}

export async function loadIterationDiff(
  fromId: string,
  toId: string,
  requestedMode: DiffComputationMode,
  preserveCamera: boolean
): Promise<void> {
  const fromIter = vstate.timelineIterations.find((it) => it.id === fromId);
  const toIter = vstate.timelineIterations.find((it) => it.id === toId);
  if (!fromIter || !toIter || !canDiffIterationPair(fromIter, toIter)) {
    return;
  }

  // Instant 0 ms overlay preview if both operands are already cached client-side
  previewInstantDragOverlay(fromId, toId);

  if (vstate.isStandaloneMode) {
    const fromEntry = vstate.standaloneTimelineMap.get(fromId);
    const toEntry = vstate.standaloneTimelineMap.get(toId);
    const toParams =
      toEntry?.parameters ??
      (typeof toEntry?.sourceCode === 'string' ? parseCustomizerParameters(toEntry.sourceCode) : []);
    const fromParams =
      fromEntry?.parameters ??
      (typeof fromEntry?.sourceCode === 'string' ? parseCustomizerParameters(fromEntry.sourceCode) : undefined);
    vstate.customizerSchemaKey = '';
    vhooks.renderCustomizerUI(toParams, toEntry?.overrides ?? {}, {
      fromLabel: fromIter.label,
      toLabel: toIter.label,
      fromParameters: fromParams,
      fromOverrides: fromEntry?.overrides,
      fromParameterState: fromEntry?.parameterState ?? fromIter.parameterState,
    });
    renderTimelineBar(false);
    vhooks.rebuildPinMarkers();
    vhooks.updateHistoricalCustomizerGuard();
    return;
  }

  if (!vstate.currentModelKey) return;
  const cachedDiff = getCachedViewerDiffPayload(
    vstate.currentModelKey,
    fromId,
    fromIter.depsSha256,
    toId,
    toIter.depsSha256,
    requestedMode
  );
  if (cachedDiff) {
    vstate.renderGeneration++;
    setSpinner(false);
    setCheckoutProgressBanner(false, undefined, undefined, false);
    vhooks.applyRenderResult(cachedDiff, preserveCamera, false);
    return;
  }

  const gen = ++vstate.renderGeneration;
  const reqKey = `iterdiff_${gen}`;
  vstate.activeRequestKey = reqKey;
  const rangeLabel = `${fromIter.label}→${toIter.label}`;
  const uncachedLabels: string[] = [];
  if (!getCachedViewerMesh(fromId)) uncachedLabels.push(fromIter.label);
  if (!getCachedViewerMesh(toId)) uncachedLabels.push(toIter.label);
  const checkoutMsg =
    uncachedLabels.length > 0
      ? `Checking out ${uncachedLabels.join(' & ')} for diff ${rangeLabel}…`
      : requestedMode === 'csg3'
        ? `Computing 3-way diff ${rangeLabel}…`
        : `Loading diff ${rangeLabel}…`;
  setCheckoutProgressBanner(true, rangeLabel, checkoutMsg, false);
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'diff_iterations',
        modelKey: vstate.currentModelKey,
        fromIterationId: fromId,
        toIterationId: toId,
        mode: requestedMode,
        projectId: vstate.currentProjectId ?? undefined,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('diff'),
      },
    });
    if (gen !== vstate.renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      if (sc.ok && sc.mode) {
        if (typeof sc.headDataText === 'string') {
          cacheViewerMesh(vstate.currentModelKey, fromId, sc.mode, sc.headDataText);
        }
        if (typeof sc.dataText === 'string') {
          cacheViewerMesh(vstate.currentModelKey, toId, sc.mode, sc.dataText);
        }
      }
      cacheViewerDiffPayload(
        vstate.currentModelKey,
        fromId,
        fromIter.depsSha256,
        toId,
        toIter.depsSha256,
        requestedMode,
        sc
      );
      vhooks.applyRenderResult(sc, preserveCamera, false);
    } else {
      setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    setCheckoutProgressBanner(false, undefined, undefined, false);
    showEmptyState('Diff Error', err instanceof Error ? err.message : String(err));
  }
}

export function updateCheckoutRestoreButtonState(): void {
  if (!vdom.btnTimelineRestore) return;
  vdom.btnTimelineRestore.disabled = vstate.isCheckingOutIteration;
  vdom.btnTimelineRestore.classList.toggle('checking-out', vstate.isCheckingOutIteration);
  vdom.btnTimelineRestore.setAttribute('aria-busy', String(vstate.isCheckingOutIteration));
  if (vstate.isCheckingOutIteration) {
    vdom.btnTimelineRestore.textContent = '';
    const spin = document.createElement('span');
    spin.className = 'btn-inline-spinner';
    spin.setAttribute('aria-hidden', 'true');
    vdom.btnTimelineRestore.append(spin, document.createTextNode('Checking out…'));
    vdom.btnTimelineRestore.title = `Checking out ${vstate.checkoutTargetLabel ?? 'selected version'} and its dependencies in background…`;
  }
}

export function setCheckoutProgressBanner(
  active: boolean,
  label?: string,
  message?: string,
  lockRestoreButton = true
): void {
  if (lockRestoreButton) {
    vstate.isCheckingOutIteration = active;
  }
  vstate.checkoutTargetLabel = active ? (label ?? vstate.checkoutTargetLabel) : null;
  const displayLabel = label ?? vstate.checkoutTargetLabel ?? 'version';
  const bannerMsg =
    message || `Checking out ${displayLabel} and its dependencies in background…`;
  const pillMsg = message || `Checking out ${displayLabel}…`;

  if (vdom.historyCheckoutBanner) {
    vdom.historyCheckoutBanner.classList.toggle('hidden', !active);
  }
  if (vdom.historyCheckoutText && active) {
    vdom.historyCheckoutText.textContent = bannerMsg;
  }
  if (vdom.hudCheckoutPill) {
    vdom.hudCheckoutPill.classList.toggle('hidden', !active);
  }
  if (vdom.hudCheckoutText && active) {
    vdom.hudCheckoutText.textContent = pillMsg;
  }
  if (lockRestoreButton) {
    if (active) {
      updateCheckoutRestoreButtonState();
    } else if (vdom.btnTimelineRestore) {
      vdom.btnTimelineRestore.disabled = false;
      vdom.btnTimelineRestore.classList.remove('checking-out');
      vdom.btnTimelineRestore.removeAttribute('aria-busy');
      const restorable = getRestorableIteration(vstate.timelineSelection);
      if (restorable && vstate.restoreDriftPendingIterId !== restorable.id) {
        vdom.btnTimelineRestore.textContent = `Restore ${restorable.label}`;
        vdom.btnTimelineRestore.title = `Checkout ${vstate.currentDisplayName} and its dependencies to ${restorable.label}`;
      }
    }
  }
}

export async function handleRestoreSelectedIteration(): Promise<void> {
  if (vstate.isStandaloneMode || !vstate.currentModelKey || vstate.isCheckingOutIteration) return;
  const iter = getRestorableIteration(vstate.timelineSelection);
  if (!iter) return;
  const iterId = iter.id;
  const restoreDesc = normalizeIterationDescription(
    iter.description ? `Restored ${iter.label}: ${iter.description}` : `Restored from ${iter.label}`
  );

  // Direct .scad file open (view_scad_file): fetch historical source & write via host resource write
  // Runs completely non-blocking without covering the 3D viewport with #spinner.
  if (!vstate.currentProjectId && vstate.currentFileUri && vstate.canWriteFile) {
    const gen = ++vstate.renderGeneration;
    setCheckoutProgressBanner(true, iter.label, `Checking out ${iter.label} in background…`);
    try {
      const iterRes = await rpcRequest('tools/call', {
        name: 'render_scad',
        arguments: {
          action: 'get_iteration',
          modelKey: vstate.currentModelKey,
          iterationId: iterId,
        },
      });
      if (gen !== vstate.renderGeneration) return;
      const iterSc = iterRes.structuredContent as RenderPayload | undefined;
      if (!iterSc?.ok || typeof iterSc.sourceCode !== 'string') {
        renderConsoleLogs([], `Checkout failed: could not load source for ${iter.label}.`);
        return;
      }
      await rpcRequest('com.google.antigravity/resources/write', {
        uri: vstate.currentFileUri,
        text: iterSc.sourceCode,
      });
      if (gen !== vstate.renderGeneration) return;
      vstate.currentSourceCode = iterSc.sourceCode;
      vstate.customizerOverrides = { ...(iterSc.overrides ?? {}) };
      vstate.liveCustomizerOverrides = { ...vstate.customizerOverrides };
      vstate.customizerSchemaKey = '';
      renderConsoleLogs([
        { severity: 'info', message: `Checked out ${vstate.currentDisplayName} to ${iter.label}.` },
      ]);
      setCheckoutProgressBanner(true, iter.label, `Re-rendering checked-out ${iter.label}…`);
      await vhooks.requestServerRender(true, 'manual', restoreDesc, true);
    } catch (err) {
      if (gen !== vstate.renderGeneration) return;
      renderConsoleLogs([], `Checkout failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCheckoutProgressBanner(false);
    }
    return;
  }

  const force = vstate.restoreDriftPendingIterId === iterId;
  const gen = ++vstate.renderGeneration;
  // Run completely non-blocking: keep the 3D viewport interactive while showing checkout progress
  setCheckoutProgressBanner(
    true,
    iter.label,
    `Checking out ${iter.label} and its dependencies…`
  );
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'restore_iteration',
        modelKey: vstate.currentModelKey,
        iterationId: iterId,
        projectId: vstate.currentProjectId ?? undefined,
        expectedCurrentDepsSha256: vstate.latestRecordedDepsSha256 ?? undefined,
        force,
      },
    });
    if (gen !== vstate.renderGeneration) return;
    const sc = res.structuredContent as
      | {
          ok?: boolean;
          restored?: boolean;
          driftDetected?: boolean;
          currentDepsSha256?: string;
          sourceCode?: string;
          restoredFiles?: string[];
          restoredFileCount?: number;
          overrides?: Record<string, ParameterValue>;
          parameterState?: Record<string, ParameterValue>;
          message?: string;
        }
      | undefined;

    if (sc?.driftDetected && !sc.restored) {
      vstate.restoreDriftPendingIterId = iterId;
      if (vdom.btnTimelineRestore) {
        vdom.btnTimelineRestore.textContent = `Confirm Restore ${iter.label}?`;
        vdom.btnTimelineRestore.title =
          sc.message || 'Workspace files changed on disk — click again to force checkout';
      }
      renderConsoleLogs(
        [
          {
            severity: 'warning',
            message:
              sc.message ||
              `Workspace files changed since last render — click "Confirm Restore ${iter.label}?" to overwrite.`,
          },
        ]
      );
      return;
    }

    vstate.restoreDriftPendingIterId = null;
    if (sc?.restored) {
      if (typeof sc.sourceCode === 'string') {
        vstate.currentSourceCode = sc.sourceCode;
      }
      vstate.customizerOverrides = { ...(sc.overrides ?? {}) };
      vstate.liveCustomizerOverrides = { ...vstate.customizerOverrides };
      vstate.customizerSchemaKey = '';
      const fileCount = sc.restoredFileCount ?? sc.restoredFiles?.length ?? 1;
      const doneMsg =
        sc.message ||
        (fileCount > 1
          ? `Checked out ${vstate.currentDisplayName} to ${iter.label} (${fileCount} files).`
          : `Checked out ${vstate.currentDisplayName} to ${iter.label}.`);
      renderConsoleLogs([{ severity: 'info', message: doneMsg }]);
      setCheckoutProgressBanner(
        true,
        iter.label,
        `Re-rendering checked-out ${iter.label}${fileCount > 1 ? ` (${fileCount} files)` : ''}…`
      );
      await vhooks.requestServerRender(true, 'manual', restoreDesc, true);
    } else if (sc?.message) {
      renderConsoleLogs([], sc.message);
    }
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    renderConsoleLogs([], `Checkout failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    setCheckoutProgressBanner(false);
  }
}

export async function handleClearInlineTimeline(): Promise<void> {
  if (vstate.isStandaloneMode || !vstate.currentModelKey) return;
  try {
    await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'clear_iterations',
        modelKey: vstate.currentModelKey,
        projectId: vstate.currentProjectId ?? undefined,
      },
    });
    vstate.timelineIterations = [];
    vstate.timelineSelection = null;
    vstate.pendingNewIterationId = null;
    vstate.activeIterationId = null;
    vstate.activeDiffRangeLabel = null;
    vstate.activeSingleDescription = null;
    clearViewerRevisionCaches();
    vhooks.clearAllPins(false);
    vhooks.exitDiffMode(true);
    renderTimelineBar(false);
  } catch (err) {
    renderConsoleLogs([], `Clear timeline failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function setHistoryMigrationBanner(active: boolean, legacyCount?: number): void {
  const msg =
    legacyCount && legacyCount > 0
      ? `Converting history metadata (${legacyCount} legacy version${legacyCount === 1 ? '' : 's'}) in background…`
      : 'Converting history metadata in background…';
  if (vdom.historyMigrationText) {
    vdom.historyMigrationText.textContent = msg;
  }
  if (vdom.customizerMigrationText) {
    vdom.customizerMigrationText.textContent = msg;
  }
  vdom.historyMigrationBanner?.classList.toggle('hidden', !active);
  vdom.customizerMigrationBanner?.classList.toggle('hidden', !active);
}

export function maybeStartBackgroundHistoryMigration(
  modelKey: string | null | undefined,
  needsMigration: boolean | undefined,
  legacyCount: number | undefined
): void {
  if (vstate.isStandaloneMode || !modelKey || !needsMigration) {
    if (!modelKey || vstate.activeMigrationModelKey !== modelKey) {
      if (!vstate.activeMigrationModelKey) {
        setHistoryMigrationBanner(false);
      }
    }
    return;
  }
  if (vstate.migratingHistoryModelKeys.has(modelKey)) {
    if (vstate.currentModelKey === modelKey) {
      setHistoryMigrationBanner(true, legacyCount);
    }
    return;
  }

  vstate.migratingHistoryModelKeys.add(modelKey);
  vstate.activeMigrationModelKey = modelKey;
  setHistoryMigrationBanner(true, legacyCount);

  void (async () => {
    try {
      const res = await rpcRequest('tools/call', {
        name: 'render_scad',
        arguments: {
          action: 'migrate_history_metadata',
          modelKey,
          projectId: vstate.currentProjectId ?? undefined,
          displayName: vstate.currentDisplayName,
        },
      });
      const sc = res.structuredContent as
        | {
            ok?: boolean;
            modelKey?: string;
            hasGitHead?: boolean;
            isInline?: boolean;
            migratedCount?: number;
            missingCount?: number;
            iterations?: IterationSummary[];
            persistedPins?: SpatialPin[];
          }
        | undefined;
      if (vstate.currentModelKey === modelKey && sc?.ok && Array.isArray(sc.iterations)) {
        vstate.timelineIterations = sc.iterations;
        vstate.timelineHasGitHead = Boolean(sc.hasGitHead);
        if (typeof sc.isInline === 'boolean') vstate.timelineIsInline = sc.isInline;
        renderTimelineBar(false);
        const migrated = sc.migratedCount ?? 0;
        const missing = sc.missingCount ?? 0;
        if (migrated > 0 && missing > 0) {
          showActionToast(
            `History metadata converted (${migrated} updated, ${missing} without metadata)`
          );
        } else if (migrated > 0) {
          showActionToast(
            `History metadata converted (${migrated} version${migrated === 1 ? '' : 's'})`
          );
        } else if (missing > 0) {
          showActionToast(
            `History check complete (${missing} version${missing === 1 ? '' : 's'} without metadata)`
          );
        }
        // Refresh Params panel live if inspecting a historical version so newly converted diff badges appear
        if (isViewingHistoricalIteration() && vstate.lastCustomizerRenderArgs) {
          const activeSummary = getActiveIterationSummary();
          const refreshedDiffCtx = vstate.activeDiffRangeLabel
            ? vstate.lastCustomizerRenderArgs.diffCtx
            : buildPreviousIterationDiffContext(vstate.activeIterationId);
          vstate.customizerSchemaKey = '';
          vhooks.renderCustomizerUI(
            vstate.lastCustomizerRenderArgs.parameters,
            vstate.lastCustomizerRenderArgs.activeOverrides,
            refreshedDiffCtx,
            {
              ...vstate.lastCustomizerRenderArgs.options,
              missingMetadata: Boolean(
                vstate.lastCustomizerRenderArgs.options?.missingMetadata ||
                  activeSummary?.parameterMetadataMissing
              ),
            }
          );
        }
      }
    } catch {
      // Non-fatal: keep existing timeline intact
    } finally {
      vstate.migratingHistoryModelKeys.delete(modelKey);
      if (vstate.activeMigrationModelKey === modelKey) {
        vstate.activeMigrationModelKey = null;
        setHistoryMigrationBanner(false);
      }
    }
  })();
}

export async function refreshTimelineListFromServer(): Promise<void> {
  if (vstate.isStandaloneMode || !vstate.currentModelKey) return;
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'list_iterations',
        modelKey: vstate.currentModelKey,
        projectId: vstate.currentProjectId ?? undefined,
      },
    });
    const sc = res.structuredContent as
      | {
          ok?: boolean;
          modelKey?: string;
          hasGitHead?: boolean;
          isInline?: boolean;
          needsParameterMigration?: boolean;
          legacyMigrationCount?: number;
          iterations?: IterationSummary[];
          persistedPins?: SpatialPin[];
        }
      | undefined;
    if (sc?.ok && Array.isArray(sc.iterations)) {
      vstate.timelineIterations = sc.iterations;
      vstate.timelineHasGitHead = Boolean(sc.hasGitHead);
      if (typeof sc.isInline === 'boolean') vstate.timelineIsInline = sc.isInline;
      if (vstate.spatialPins.length === 0 && Array.isArray(sc.persistedPins) && sc.persistedPins.length > 0) {
        vhooks.hydratePersistedPins(sc.persistedPins);
      }
      renderTimelineBar(false);
      maybeStartBackgroundHistoryMigration(
        sc.modelKey ?? vstate.currentModelKey,
        sc.needsParameterMigration,
        sc.legacyMigrationCount
      );
    }
  } catch {
    // Non-fatal
  }
}

export async function hydrateHistoryForOpenedFile(
  displayName: string,
  sourceCode: string,
  expectedFileUri: string
): Promise<void> {
  if (vstate.isStandaloneMode) return;
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'list_iterations',
        displayName,
        code: sourceCode,
      },
    });
    if (vstate.currentFileUri !== expectedFileUri || vstate.currentProjectId !== null) return;
    const sc = res.structuredContent as
      | {
          ok?: boolean;
          modelKey?: string;
          hasGitHead?: boolean;
          isInline?: boolean;
          needsParameterMigration?: boolean;
          legacyMigrationCount?: number;
          iterations?: IterationSummary[];
          persistedPins?: SpatialPin[];
        }
      | undefined;
    if (sc?.ok && Array.isArray(sc.iterations) && sc.iterations.length > 0) {
      if (sc.modelKey) {
        vstate.currentModelKey = sc.modelKey;
      }
      vstate.timelineIterations = sc.iterations;
      vstate.timelineHasGitHead = Boolean(sc.hasGitHead);
      vstate.timelineIsInline = Boolean(sc.isInline);
      vstate.historyLoadedViaFileOpen = true;
      const latest = getLatestTimelineIteration();
      if (latest) {
        vstate.timelineSelection = { fromId: latest.id, toId: latest.id };
        vstate.activeIterationId = latest.id;
        if (latest.depsSha256) {
          vstate.latestRecordedDepsSha256 = latest.depsSha256;
        }
      }
      if (vstate.spatialPins.length === 0 && Array.isArray(sc.persistedPins) && sc.persistedPins.length > 0) {
        vhooks.hydratePersistedPins(sc.persistedPins);
      }
      renderTimelineBar(true);
      if (!vstate.historyDrawerUserToggled && !vstate.historyDrawerOpen) {
        setHistoryDrawerOpen(true, false);
      }
      maybeStartBackgroundHistoryMigration(
        vstate.currentModelKey,
        sc.needsParameterMigration,
        sc.legacyMigrationCount
      );
    } else {
      vstate.historyLoadedViaFileOpen = false;
      renderTimelineBar(false);
    }
  } catch {
    // Non-fatal if persisted history lookup fails
  }
}

export function maybeAutoOpenHistoryDrawer(isDiffPayload: boolean): void {
  if (vstate.historyDrawerUserToggled || vstate.historyDrawerOpen) return;
  if (vstate.timelineIterations.length >= 2 || (isDiffPayload && vstate.timelineIterations.length > 0)) {
    setHistoryDrawerOpen(true, false);
  }
}

export function syncTimelineFromPayload(
  payload: RenderPayload,
  isExternalToolResult: boolean
): { skipViewportOverwrite: boolean; slideDiffTo?: TimelineSelection; switchedModel: boolean } {
  const tl = payload.timeline;
  const standaloneRaw = tl?.standaloneEntries ?? payload.standaloneTimeline;
  if (vstate.isStandaloneMode && Array.isArray(standaloneRaw) && standaloneRaw.length > 0) {
    vstate.standaloneTimelineMap.clear();
    for (const entry of standaloneRaw.slice(0, STANDALONE_MAX_ITERATIONS)) {
      vstate.standaloneTimelineMap.set(entry.id, entry);
    }
  }

  const nextModelKey = tl?.modelKey ?? payload.modelKey ?? null;
  const switchedModel = Boolean(vstate.currentModelKey && nextModelKey && nextModelKey !== vstate.currentModelKey);
  if (switchedModel) {
    clearViewerRevisionCaches();
    vstate.timelineIterations = [];
    vstate.timelineSelection = null;
    vstate.pendingNewIterationId = null;
    vstate.activeIterationId = null;
    vstate.activeDiffRangeLabel = null;
    vstate.restoreDriftPendingIterId = null;
    vstate.historyLoadedViaFileOpen = false;
    vstate.customizerUserDismissedWhileHistorical = false;
    vhooks.clearAllPins(false);
    vhooks.clearAllKeptMeasurements();
  }
  if (nextModelKey) {
    vstate.currentModelKey = nextModelKey;
  }

  if (!tl || !Array.isArray(tl.iterations)) {
    if (payload.iterationId) {
      vstate.activeIterationId = payload.iterationId;
    }
    if (!vstate.isStandaloneMode && vstate.currentModelKey && (switchedModel || vstate.timelineIterations.length === 0)) {
      void refreshTimelineListFromServer();
    }
    return { skipViewportOverwrite: false, switchedModel };
  }

  const prevIterations = vstate.timelineIterations;
  vstate.timelineIterations = tl.iterations;
  vstate.timelineHasGitHead = Boolean(tl.hasGitHead);
  vstate.timelineIsInline = Boolean(tl.isInline);
  if (isExternalToolResult) {
    vstate.historyLoadedViaFileOpen = false;
  }

  if (tl.needsParameterMigration) {
    if (!vstate.historyDrawerUserToggled && !vstate.historyDrawerOpen) {
      setHistoryDrawerOpen(true, false);
    }
    maybeStartBackgroundHistoryMigration(
      vstate.currentModelKey,
      tl.needsParameterMigration,
      tl.legacyMigrationCount
    );
  } else if (vstate.activeMigrationModelKey !== vstate.currentModelKey) {
    setHistoryMigrationBanner(false);
  }

  const latestIter = getLatestTimelineIteration();
  if (latestIter?.depsSha256) {
    vstate.latestRecordedDepsSha256 = latestIter.depsSha256;
  }

  if (
    (switchedModel || (prevIterations.length === 0 && vstate.spatialPins.length === 0)) &&
    Array.isArray(tl.persistedPins) &&
    tl.persistedPins.length > 0
  ) {
    vhooks.hydratePersistedPins(tl.persistedPins);
  }

  if (payload.isDiff && payload.fromIterationId && payload.toIterationId) {
    vstate.timelineSelection = { fromId: payload.fromIterationId, toId: payload.toIterationId };
    vstate.activeIterationId = payload.toIterationId;
    vstate.pendingNewIterationId = null;
    renderTimelineBar(false);
    maybeAutoOpenHistoryDrawer(true);
    return { skipViewportOverwrite: false, switchedModel };
  }

  const incomingId =
    payload.iterationId ?? tl.activeIterationId ?? latestIter?.id ?? '';

  if (payload.dataText && incomingId && payload.ok) {
    cacheViewerMesh(vstate.currentModelKey, incomingId, payload.mode === '2d' ? '2d' : '3d', payload.dataText);
  }

  if (isExternalToolResult && !payload.isDiff && vstate.timelineIterations.length > 0 && incomingId) {
    const follow = resolveNextTimelineSelection(
      vstate.timelineSelection,
      prevIterations,
      vstate.timelineIterations,
      incomingId
    );
    vstate.timelineSelection = follow.selection;
    vstate.pendingNewIterationId = follow.pendingNewId ?? null;

    if (follow.action === 'stay_notify') {
      renderTimelineBar(false);
      maybeAutoOpenHistoryDrawer(false);
      return { skipViewportOverwrite: true, switchedModel };
    }
    if (follow.action === 'slide_diff') {
      vstate.activeIterationId = follow.selection.toId;
      renderTimelineBar(true);
      maybeAutoOpenHistoryDrawer(true);
      return { skipViewportOverwrite: true, slideDiffTo: follow.selection, switchedModel };
    }
    // follow_single or init
    vstate.activeIterationId = follow.selection.toId;
    renderTimelineBar(true);
    maybeAutoOpenHistoryDrawer(false);
    return { skipViewportOverwrite: false, switchedModel };
  }

  if (incomingId) {
    vstate.timelineSelection = { fromId: incomingId, toId: incomingId };
    vstate.activeIterationId = incomingId;
    vstate.pendingNewIterationId = null;
  }
  renderTimelineBar(true);
  maybeAutoOpenHistoryDrawer(Boolean(payload.isDiff));
  return { skipViewportOverwrite: false, switchedModel };
}

export function buildPreviousIterationDiffContext(
  iterId: string | null
): CustomizerRenderDiffContext | undefined {
  if (!iterId || vstate.timelineIterations.length < 2) return undefined;
  const idx = vstate.timelineIterations.findIndex((it) => it.id === iterId);
  if (idx <= 0) return undefined;
  const curr = vstate.timelineIterations[idx];
  for (let i = idx - 1; i >= 0; i--) {
    const prev = vstate.timelineIterations[i];
    const prevEntry = vstate.standaloneTimelineMap.get(prev.id);
    const prevState = prev.parameterState ?? prevEntry?.parameterState;
    const prevParams =
      prevEntry?.parameters ??
      (typeof prevEntry?.sourceCode === 'string' ? parseCustomizerParameters(prevEntry.sourceCode) : undefined);
    if (prevState || (prevParams && prevParams.length > 0)) {
      return {
        fromLabel: prev.label,
        toLabel: curr.label,
        fromParameters: prevParams,
        fromOverrides: prevEntry?.overrides,
        fromParameterState: prevState,
      };
    }
  }
  return undefined;
}
