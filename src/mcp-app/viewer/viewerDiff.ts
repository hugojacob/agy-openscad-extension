// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  computeThreeWayDiffStats,
  computeTriangleSetMeshDiff,
  formatDiffHudStats,
  formatSurfaceDiffHudStats,
  formatThreeWayDiffHudStats,
  type ThreeWayDiffStats,
} from '../../shared/geometryDiff.ts';
import { canDiffIterationPair, normalizeIterationDescription } from '../../shared/iterationHistory.ts';
import { parseOffMesh, type ParsedMesh } from '../../shared/offParser.ts';
import { parseCustomizerParameters } from '../../shared/openscadParser.ts';
import type {
  CustomizerParameter,
  DiffDisplayMode,
  ParameterValue,
} from '../../shared/protocol.ts';
import { vdom } from './viewerDom.ts';
import {
  appendConsoleLog,
  getActiveIterationSummary,
  getSupersedeKey,
  hideEmptyState,
  isViewingHistoricalIteration,
  renderConsoleLogs,
  rpcNotify,
  rpcRequest,
  setDiffViewStyle,
  setSpinner,
  showActionToast,
  showEmptyState,
  syncSplitWipeUi,
  toggleSplitWipeRightMode,
  updateSplitWipeRatioFromClientX,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';
import {
  applyDiffLayerVisibilityUi,
  cacheViewerMesh,
  getDisplayDescendingIterations,
  getSelectionDescIndices,
  updateHudChangeDescription,
} from './viewerTimelineCache.ts';
import type {
  CustomizerRenderDiffContext,
  CustomizerRenderOptions,
  RenderPayload,
} from './viewerTypes.ts';

export function applyRenderResult(
  payload: RenderPayload,
  preserveCamera: boolean,
  isExternalToolResult = false
): void {
  setSpinner(false);
  if (!vstate.isCheckingOutIteration) {
    vhooks.setCheckoutProgressBanner(false, undefined, undefined, false);
  }
  if (isExternalToolResult) {
    vstate.pendingExternalPinTransition = true;
  }

  // Update displayName & projectId BEFORE syncTimelineFromPayload so any background
  // migrate_history_metadata or refreshTimelineListFromServer RPC sends the NEW model's credentials.
  const incomingModelKey = payload.timeline?.modelKey ?? payload.modelKey ?? vstate.currentModelKey;
  if (payload.displayName) {
    vstate.currentDisplayName = payload.displayName;
    vdom.hudFile.textContent = vstate.currentDisplayName;
  }
  if (isExternalToolResult) {
    vstate.currentFileUri = null;
    vstate.lastRenderedFileMesh = null;
    vstate.currentProjectId = payload.projectId ?? null;
    if (vstate.currentProjectId) {
      vstate.canMutateHistory = true;
      if (incomingModelKey) {
        vstate.failedMigrationModelKeys.delete(incomingModelKey);
        vstate.pinPersistNoticeModelKeys.delete(incomingModelKey);
      }
    } else {
      vstate.canMutateHistory = false;
    }
  } else if (payload.projectId !== undefined) {
    vstate.currentProjectId = payload.projectId;
    if (payload.projectId) {
      vstate.canMutateHistory = true;
      if (incomingModelKey) {
        vstate.failedMigrationModelKeys.delete(incomingModelKey);
        vstate.pinPersistNoticeModelKeys.delete(incomingModelKey);
      }
    }
  }

  const timelineSync = vhooks.syncTimelineFromPayload(payload, isExternalToolResult);
  if (timelineSync.slideDiffTo) {
    vstate.pendingExternalPinTransition = false;
    void vhooks.loadIterationDiff(
      timelineSync.slideDiffTo.fromId,
      timelineSync.slideDiffTo.toId,
      'csg3',
      true
    );
    return;
  }
  if (timelineSync.skipViewportOverwrite) {
    vstate.pendingExternalPinTransition = false;
    return;
  }

  const sameModelPreserveCamera =
    preserveCamera ||
    (isExternalToolResult && !timelineSync.switchedModel && Boolean(vstate.lastModelIdentity));

  if (typeof payload.sourceCode === 'string') {
    vstate.currentSourceCode = payload.sourceCode;
  }
  const viewingHistorical = isViewingHistoricalIteration();
  if (timelineSync.switchedModel && vstate.customizerDebounce) {
    clearTimeout(vstate.customizerDebounce);
    vstate.customizerDebounce = undefined;
  }
  if (isExternalToolResult) {
    if (vstate.customizerDebounce) {
      clearTimeout(vstate.customizerDebounce);
      vstate.customizerDebounce = undefined;
    }
    vstate.customizerOverrides = { ...(payload.overrides ?? {}) };
    vstate.liveCustomizerOverrides = { ...vstate.customizerOverrides };
    vstate.customizerSchemaKey = '';
  } else {
    if (!payload.isDiff && !viewingHistorical && vstate.customizerDebounce === undefined) {
      const nextLive =
        payload.overrides !== undefined ? { ...payload.overrides } : { ...vstate.liveCustomizerOverrides };
      vstate.customizerOverrides = nextLive;
      vstate.liveCustomizerOverrides = { ...nextLive };
    }
  }

  vdom.btnDiff.classList.toggle('hidden', vstate.isStandaloneMode || !vstate.currentProjectId);

  const isFailedLoadPayload = payload.ok === false && payload.status !== 'error';
  const displayedOverrides: Record<string, ParameterValue> =
    viewingHistorical || payload.isDiff ? { ...(payload.overrides ?? {}) } : vstate.customizerOverrides;
  const resolvedParams: CustomizerParameter[] | undefined =
    payload.parameters ??
    (typeof payload.sourceCode === 'string' && payload.sourceCode.trim().length > 0
      ? parseCustomizerParameters(payload.sourceCode)
      : payload.parameterState !== undefined
        ? []
        : undefined);
  const activeSummaryForParams = getActiveIterationSummary();
  const effectiveParamState = payload.parameterState ?? activeSummaryForParams?.parameterState;
  const isMissingMetadata = Boolean(
    !isFailedLoadPayload &&
      (payload.parameterMetadataMissing ||
        (viewingHistorical &&
          !payload.isDiff &&
          (activeSummaryForParams?.parameterMetadataMissing ||
            (resolvedParams === undefined && !effectiveParamState))))
  );

  let customizerDiffCtx: CustomizerRenderDiffContext | undefined;
  let baselineMissingMetadata = false;
  let baselineLabelForNote: string | undefined;
  if (payload.isDiff && !isFailedLoadPayload) {
    const fromIterSummary = payload.fromIterationId
      ? vstate.timelineIterations.find((it) => it.id === payload.fromIterationId)
      : undefined;
    const fromEntry = payload.fromIterationId
      ? vstate.standaloneTimelineMap.get(payload.fromIterationId)
      : undefined;
    baselineLabelForNote = payload.fromLabel || payload.headRef || fromIterSummary?.label || 'Before';
    baselineMissingMetadata = Boolean(
      payload.fromParameterMetadataMissing ||
        fromIterSummary?.parameterMetadataMissing ||
        fromEntry?.parameterMetadataMissing
    );
    const hasBaseline = Boolean(
      !baselineMissingMetadata &&
        ((payload.fromParameters && payload.fromParameters.length > 0) ||
          payload.fromParameterState ||
          fromEntry?.parameters?.length ||
          fromEntry?.parameterState ||
          fromIterSummary?.parameterState)
    );
    if (hasBaseline) {
      customizerDiffCtx = {
        fromLabel: baselineLabelForNote,
        toLabel: payload.toLabel || activeSummaryForParams?.label || 'After',
        fromParameters: payload.fromParameters ?? fromEntry?.parameters,
        fromOverrides: payload.fromOverrides ?? fromEntry?.overrides,
        fromParameterState:
          payload.fromParameterState ?? fromEntry?.parameterState ?? fromIterSummary?.parameterState,
      };
    }
  } else if (viewingHistorical && !isMissingMetadata && !isFailedLoadPayload) {
    customizerDiffCtx = vhooks.buildPreviousIterationDiffContext(vstate.activeIterationId);
  }

  if (
    !isFailedLoadPayload &&
    (resolvedParams !== undefined ||
      effectiveParamState !== undefined ||
      customizerDiffCtx ||
      isMissingMetadata ||
      baselineMissingMetadata)
  ) {
    const paramsForUi = resolvedParams ?? [];
    const customizerUiOptions: CustomizerRenderOptions = {
      ...(isMissingMetadata ? { missingMetadata: true } : {}),
      ...(baselineMissingMetadata ? { baselineMissingMetadata: true } : {}),
      ...(effectiveParamState ? { parameterState: effectiveParamState } : {}),
      versionLabel: payload.toLabel || activeSummaryForParams?.label || undefined,
      baselineLabel: baselineLabelForNote,
    };
    const key = JSON.stringify({
      name: vstate.currentDisplayName,
      proj: vstate.currentProjectId,
      iter: vstate.activeIterationId,
      isDiff: Boolean(payload.isDiff),
      fromIter: payload.fromIterationId ?? null,
      params: paramsForUi,
      overrides: displayedOverrides,
      diffCtx: customizerDiffCtx ?? null,
      opts: customizerUiOptions,
    });
    if (key !== vstate.customizerSchemaKey) {
      vstate.customizerSchemaKey = key;
      vhooks.renderCustomizerUI(paramsForUi, displayedOverrides, customizerDiffCtx, customizerUiOptions);
    }
  }

  renderConsoleLogs(payload.logs ?? [], payload.error);

  if (payload.empty) {
    vstate.pendingExternalPinTransition = false;
    vstate.activeSingleDescription = null;
    exitDiffMode(false);
    vhooks.clearAllPins(false);
    vhooks.setPinModeEnabled(false);
    vdom.hudFile.textContent = 'OpenSCAD Preview';
    vdom.hudStats.textContent = 'No file selected';
    updateHudChangeDescription();
    showEmptyState(
      'No OpenSCAD Model Selected',
      'Open a .scad file in the workspace or ask the agent to preview a .scad file or code snippet.'
    );
    return;
  }

  if (payload.cancelled) {
    vstate.pendingExternalPinTransition = false;
    vdom.hudStats.textContent = 'Render cancelled';
    return;
  }

  if (!payload.ok || payload.status === 'error') {
    vstate.pendingExternalPinTransition = false;
    exitDiffMode(false);
    const activeIter = getActiveIterationSummary();
    vstate.activeSingleDescription = payload.description ?? activeIter?.description ?? null;
    vdom.hudFile.textContent = activeIter
      ? `${vstate.currentDisplayName} (${activeIter.label} · Error)`
      : vstate.currentDisplayName;
    vdom.hudStats.textContent = payload.timedOut
      ? `Timed out (${Math.round(payload.durationMs ?? 0)} ms)`
      : `Error (${Math.round(payload.durationMs ?? 0)} ms)`;
    updateHudChangeDescription();
    showEmptyState(
      payload.timedOut
        ? 'Render Timed Out'
        : payload.isDiff
          ? 'Diff Unavailable'
          : activeIter
            ? `Failed Iteration (${activeIter.label})`
            : 'Render Failed',
      payload.error || payload.errorSummary || 'OpenSCAD render failed.'
    );
    vhooks.updateHistoricalCustomizerGuard();
    return;
  }

  const hasDeferredDiffChannels = Boolean(
    payload.isDiff &&
      (payload.headMeshDeferred ||
        payload.unchangedMeshDeferred ||
        payload.addedMeshDeferred ||
        payload.removedMeshDeferred)
  );
  if (payload.meshDeferred || hasDeferredDiffChannels) {
    void fetchDeferredMesh(payload, sameModelPreserveCamera);
    return;
  }

  const wasExternal = vstate.pendingExternalPinTransition;
  vstate.pendingExternalPinTransition = false;

  hideEmptyState();
  if (payload.isDiff && payload.dataText !== undefined && payload.headDataText !== undefined) {
    const fromLabel = payload.fromLabel || payload.headRef || 'HEAD';
    const toLabel = payload.toLabel || 'Working';
    const rangeLabel =
      payload.fromLabel && payload.toLabel ? `${payload.fromLabel}→${payload.toLabel}` : `${fromLabel}→${toLabel}`;
    const fromIterSummary = payload.fromIterationId
      ? vstate.timelineIterations.find((it) => it.id === payload.fromIterationId)
      : undefined;
    const toIterSummary = payload.toIterationId
      ? vstate.timelineIterations.find((it) => it.id === payload.toIterationId)
      : undefined;
    vstate.activeDiffRef = fromLabel;
    vstate.activeDiffFromLabel = fromLabel;
    vstate.activeDiffToLabel = toLabel;
    vstate.activeDiffFromDescription = payload.fromDescription ?? fromIterSummary?.description ?? null;
    vstate.activeDiffToDescription = payload.toDescription ?? toIterSummary?.description ?? null;
    vstate.activeDiffRangeLabel = rangeLabel;
    vstate.activeDiffComputationMode = payload.computationMode ?? 'overlay';
    vstate.activeDiffMode = 'overlay';

    if (vstate.timelineIterations.length > 0) {
      const desc = getDisplayDescendingIterations();
      const { toDescIdx, fromDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
      const isDiffSel = toDescIdx < fromDescIdx;
      vhooks.renderHistoryDiffNotes(
        isDiffSel ? desc[toDescIdx] : toIterSummary,
        isDiffSel ? desc[fromDescIdx] : fromIterSummary,
        true
      );
    }

    if (payload.fromIterationId) {
      cacheViewerMesh(
        vstate.currentModelKey,
        payload.fromIterationId,
        payload.mode === '2d' ? '2d' : '3d',
        payload.headDataText
      );
    }
    if (payload.toIterationId) {
      cacheViewerMesh(
        vstate.currentModelKey,
        payload.toIterationId,
        payload.mode === '2d' ? '2d' : '3d',
        payload.dataText
      );
    }

    if (payload.mode === '2d') {
      vstate.currentMode = '2d';
      vstate.currentBounds = null;
      vstate.currentTriangleCount = 0;
      vstate.activeDiffSurfaceCounts = null;
      vdom.canvas3d.classList.add('hidden');
      vdom.viewer2dEl.classList.remove('hidden');
      try {
        const unchangedSvg =
          payload.computationMode === 'csg3' ? (payload.unchangedDataText ?? '') : '';
        const addedSvg =
          payload.computationMode === 'csg3' ? (payload.addedDataText ?? '') : payload.dataText;
        const removedSvg =
          payload.computationMode === 'csg3' ? (payload.removedDataText ?? '') : payload.headDataText;
        vruntime.viewer2d.setDiffSvgs(
          unchangedSvg,
          addedSvg,
          removedSvg,
          vstate.diffLayerVisibility,
          sameModelPreserveCamera,
          payload.headDataText,
          payload.dataText
        );
        vdom.hudFile.textContent = `${vstate.currentDisplayName} (${rangeLabel})`;
        vdom.diffRefLabel.textContent = 'Removed';
        vdom.hudDiff.classList.remove('hidden');
        vdom.btnDiff.classList.add('active');
        applyDiffLayerVisibilityUi();
        setDiffUiMode('overlay');
        const fallbackNote = payload.fallbackReason ? ` (Overlay: ${payload.fallbackReason})` : '';
        vdom.hudStats.textContent = `2D Diff ${rangeLabel}${fallbackNote} · ${Math.round(payload.durationMs ?? 0)} ms`;
        vhooks.syncPinsAfterRender(wasExternal, '2d', timelineSync.switchedModel);
        vhooks.syncMeasureModeForActiveViewport('2d');
        vhooks.updateHistoricalCustomizerGuard();
      } catch (err) {
        showEmptyState('SVG Diff Error', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    vstate.currentMode = '3d';
    vdom.viewer2dEl.classList.add('hidden');
    vdom.canvas3d.classList.remove('hidden');
    try {
      const currentMesh = parseOffMesh(payload.dataText);
      const headMesh = parseOffMesh(payload.headDataText);
      let unchangedMesh: ParsedMesh | null = null;
      let addedMesh: ParsedMesh | null = null;
      let removedMesh: ParsedMesh | null = null;
      const isThreeWay = payload.computationMode === 'csg3' && !payload.fallbackReason;
      if (isThreeWay) {
        if (payload.unchangedDataText && payload.unchangedDataText.trim()) {
          unchangedMesh = parseOffMesh(payload.unchangedDataText);
        }
        if (payload.addedDataText && payload.addedDataText.trim()) {
          addedMesh = parseOffMesh(payload.addedDataText);
        }
        if (payload.removedDataText && payload.removedDataText.trim()) {
          removedMesh = parseOffMesh(payload.removedDataText);
        }
      }

      const threeWayStats: ThreeWayDiffStats =
        payload.diffStats && 'computationMode' in payload.diffStats
          ? payload.diffStats
          : computeThreeWayDiffStats({
              currentMesh,
              headMesh,
              computationMode: isThreeWay ? 'csg3' : 'overlay',
              fallbackReason: payload.fallbackReason,
              unchangedMesh,
              addedMesh,
              removedMesh,
            });
      vstate.activeDiffStats = threeWayStats;
      vstate.currentBounds = threeWayStats.combinedBounds;
      vstate.currentTriangleCount = currentMesh.triangleCount;
      vdom.hudFile.textContent = `${vstate.currentDisplayName} (${rangeLabel})`;
      vdom.diffRefLabel.textContent = 'Removed';
      vruntime.renderer3d.resize();
      if (isThreeWay) {
        vstate.activeDiffSurfaceCounts = null;
        vruntime.renderer3d.setThreeWayDiffMeshes(
          unchangedMesh,
          addedMesh,
          removedMesh,
          currentMesh,
          headMesh,
          sameModelPreserveCamera,
          payload.fallbackReason,
          'overlay'
        );
      } else {
        const surfaceDiff = computeTriangleSetMeshDiff(headMesh, currentMesh);
        if (surfaceDiff && surfaceDiff.unchangedTriangles > 0) {
          vstate.activeDiffSurfaceCounts = {
            unchangedTriangles: surfaceDiff.unchangedTriangles,
            addedTriangles: surfaceDiff.addedTriangles,
            removedTriangles: surfaceDiff.removedTriangles,
          };
          vruntime.renderer3d.setThreeWayDiffMeshes(
            surfaceDiff.unchangedMesh,
            surfaceDiff.addedMesh,
            surfaceDiff.removedMesh,
            currentMesh,
            headMesh,
            sameModelPreserveCamera,
            undefined,
            'overlay'
          );
        } else {
          vstate.activeDiffSurfaceCounts = null;
          vruntime.renderer3d.setDiffMeshes(currentMesh, headMesh, sameModelPreserveCamera, 'overlay');
        }
      }
      applyDiffLayerVisibilityUi();
      vdom.hudDiff.classList.remove('hidden');
      vdom.btnDiff.classList.add('active');
      setDiffUiMode('overlay');
      vhooks.syncPinsAfterRender(wasExternal, '3d', timelineSync.switchedModel);
      vhooks.syncMeasureModeForActiveViewport('3d');
      vhooks.updateHistoricalCustomizerGuard();
      if (!vstate.isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 560 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  exitDiffMode(false);
  const activeIter = getActiveIterationSummary();
  vstate.activeSingleDescription = payload.description ?? activeIter?.description ?? null;
  if (activeIter) {
    vdom.hudFile.textContent = `${vstate.currentDisplayName} (${activeIter.label})`;
    if (payload.dataText) {
      cacheViewerMesh(
        vstate.currentModelKey,
        activeIter.id,
        payload.mode === '2d' ? '2d' : '3d',
        payload.dataText
      );
    }
  } else if (vstate.currentFileUri && !vstate.currentProjectId && payload.dataText) {
    vstate.lastRenderedFileMesh = {
      uri: vstate.currentFileUri,
      mode: payload.mode === '2d' ? '2d' : '3d',
      dataText: payload.dataText,
    };
  }
  updateHudChangeDescription();
  const cachedSuffix = payload.cacheHit ? ' (cached)' : '';
  if (payload.mode === '2d' && payload.dataText) {
    vstate.currentMode = '2d';
    vstate.currentBounds = null;
    vstate.currentTriangleCount = 0;
    vdom.canvas3d.classList.add('hidden');
    vdom.viewer2dEl.classList.remove('hidden');
    try {
      vruntime.viewer2d.setSvg(payload.dataText, sameModelPreserveCamera);
      vdom.hudStats.textContent = `2D SVG · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      vhooks.syncPinsAfterRender(wasExternal, '2d', timelineSync.switchedModel);
      vhooks.syncMeasureModeForActiveViewport('2d');
      vhooks.updateHistoricalCustomizerGuard();
    } catch (err) {
      showEmptyState('SVG Parse Error', err instanceof Error ? err.message : String(err));
    }
  } else if (payload.dataText) {
    vstate.currentMode = '3d';
    vdom.viewer2dEl.classList.add('hidden');
    vdom.canvas3d.classList.remove('hidden');
    try {
      const mesh = parseOffMesh(payload.dataText);
      vstate.currentBounds = mesh.bounds;
      vstate.currentTriangleCount = mesh.triangleCount;
      vruntime.renderer3d.resize();
      vruntime.renderer3d.setMesh(mesh, sameModelPreserveCamera);
      const [sx, sy, sz] = mesh.bounds.size;
      vdom.hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${mesh.triangleCount.toLocaleString()} tris · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      vhooks.syncPinsAfterRender(wasExternal, '3d', timelineSync.switchedModel);
      vhooks.syncMeasureModeForActiveViewport('3d');
      vhooks.updateHistoricalCustomizerGuard();
      if (!vstate.isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 560 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
  }
}

export function setDiffUiMode(mode: DiffDisplayMode): void {
  vstate.activeDiffMode = mode;
  document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.diffMode === mode);
  });
  vruntime.renderer3d.setDiffDisplayMode(mode);
  if (vstate.activeDiffStats) {
    if ('computationMode' in vstate.activeDiffStats) {
      if (vstate.activeDiffStats.computationMode !== 'csg3' && vstate.activeDiffSurfaceCounts) {
        vdom.hudStats.textContent = formatSurfaceDiffHudStats(
          vstate.activeDiffStats,
          vstate.activeDiffSurfaceCounts,
          mode,
          vstate.activeDiffRangeLabel || vstate.activeDiffRef
        );
      } else {
        vdom.hudStats.textContent = formatThreeWayDiffHudStats(
          vstate.activeDiffStats,
          mode,
          vstate.activeDiffRangeLabel || vstate.activeDiffRef
        );
      }
    } else {
      vdom.hudStats.textContent = formatDiffHudStats(vstate.activeDiffStats, mode, vstate.activeDiffRef);
    }
  }
  syncSplitWipeUi();
  vhooks.updateExportStlButtonState();
}

export function exitDiffMode(restoreNormal = true): void {
  vstate.activeDiffStats = null;
  vstate.activeDiffRangeLabel = null;
  vstate.activeDiffFromDescription = null;
  vstate.activeDiffToDescription = null;
  vstate.activeDiffComputationMode = 'overlay';
  vstate.activeDiffSurfaceCounts = null;
  vdom.hudDiff.classList.add('hidden');
  vdom.btnDiff.classList.remove('active');
  vruntime.renderer3d.setSplitWipeMode(false);
  vruntime.viewer2d.setSplitWipeMode(false);
  if (restoreNormal) {
    vruntime.renderer3d.clearDiffMode();
    if (vstate.timelineSelection && vstate.timelineSelection.fromId !== vstate.timelineSelection.toId) {
      vstate.timelineSelection = { fromId: vstate.timelineSelection.toId, toId: vstate.timelineSelection.toId };
      vhooks.renderTimelineBar(false);
    } else if (vstate.timelineIterations.length > 0) {
      const desc = getDisplayDescendingIterations();
      const { toDescIdx, fromDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
      vhooks.renderHistoryDiffNotes(desc[toDescIdx], desc[fromDescIdx], false);
    }
    const activeIter = getActiveIterationSummary();
    vdom.hudFile.textContent = activeIter ? `${vstate.currentDisplayName} (${activeIter.label})` : vstate.currentDisplayName;
    if (vstate.currentBounds) {
      const [sx, sy, sz] = vstate.currentBounds.size;
      vdom.hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${vstate.currentTriangleCount.toLocaleString()} tris`;
    }
    vhooks.rebuildPinMarkers();
    vhooks.updateHistoricalCustomizerGuard();
  }
  syncSplitWipeUi();
  vhooks.updateExportStlButtonState();
}

export async function requestServerDiff(refOverride?: string): Promise<void> {
  if (!vstate.currentProjectId) return;
  const gen = ++vstate.renderGeneration;
  const reqKey = `diff_${gen}`;
  vstate.activeRequestKey = reqKey;
  const targetRef = refOverride?.trim() || 'HEAD';
  vhooks.setCheckoutProgressBanner(
    true,
    targetRef,
    `Checking out ${targetRef} & diffing ${vstate.currentDisplayName}…`,
    false
  );
  try {
    const res = await rpcRequest('tools/call', {
      name: 'diff_openscad',
      arguments: {
        projectId: vstate.currentProjectId,
        ref: targetRef,
        displayName: vstate.currentDisplayName,
        overrides: vstate.customizerOverrides,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('diff'),
      },
    });
    if (gen !== vstate.renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, true);
    } else {
      vhooks.setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    vhooks.setCheckoutProgressBanner(false, undefined, undefined, false);
    showEmptyState('Diff Error', err instanceof Error ? err.message : String(err));
  }
}

export async function fetchDeferredSingleAsset(deferredMeshId: string): Promise<RenderPayload | undefined> {
  const res = await rpcRequest('tools/call', {
    name: 'render_scad',
    arguments: { deferredMeshId },
  });
  return res.structuredContent as RenderPayload | undefined;
}

export async function fetchDeferredMesh(
  originPayload: RenderPayload,
  preserveCamera: boolean
): Promise<void> {
  const gen = ++vstate.renderGeneration;
  if (originPayload.isDiff) {
    setSpinner(true, 'Loading full diff geometry...');
    try {
      const fetchIf = (deferred: boolean | undefined, id: string | undefined) =>
        deferred && id ? fetchDeferredSingleAsset(id) : Promise.resolve(undefined);

      const [curSc, headSc, unchangedSc, addedSc, removedSc] = await Promise.all([
        fetchIf(originPayload.meshDeferred, originPayload.deferredMeshId),
        fetchIf(originPayload.headMeshDeferred, originPayload.deferredHeadMeshId),
        fetchIf(originPayload.unchangedMeshDeferred, originPayload.deferredUnchangedMeshId),
        fetchIf(originPayload.addedMeshDeferred, originPayload.deferredAddedMeshId),
        fetchIf(originPayload.removedMeshDeferred, originPayload.deferredRemovedMeshId),
      ]);
      if (gen !== vstate.renderGeneration) return;

      const resolveChannel = (
        deferred: boolean | undefined,
        fetched: RenderPayload | undefined,
        inline: string | undefined
      ): string | undefined =>
        deferred ? (fetched?.ok && typeof fetched.dataText === 'string' ? fetched.dataText : undefined) : inline;

      const dataText = resolveChannel(originPayload.meshDeferred, curSc, originPayload.dataText);
      const headDataText = resolveChannel(
        originPayload.headMeshDeferred,
        headSc,
        originPayload.headDataText
      );
      const unchangedDataText = resolveChannel(
        originPayload.unchangedMeshDeferred,
        unchangedSc,
        originPayload.unchangedDataText
      );
      const addedDataText = resolveChannel(
        originPayload.addedMeshDeferred,
        addedSc,
        originPayload.addedDataText
      );
      const removedDataText = resolveChannel(
        originPayload.removedMeshDeferred,
        removedSc,
        originPayload.removedDataText
      );

      if (typeof dataText === 'string' && typeof headDataText === 'string') {
        const missingCsg3Channel =
          (Boolean(originPayload.unchangedMeshDeferred) && typeof unchangedDataText !== 'string') ||
          (Boolean(originPayload.addedMeshDeferred) && typeof addedDataText !== 'string') ||
          (Boolean(originPayload.removedMeshDeferred) && typeof removedDataText !== 'string');
        const downgradeToOverlay = missingCsg3Channel && originPayload.computationMode === 'csg3';
        applyRenderResult(
          {
            ...originPayload,
            meshDeferred: false,
            headMeshDeferred: false,
            unchangedMeshDeferred: false,
            addedMeshDeferred: false,
            removedMeshDeferred: false,
            computationMode: downgradeToOverlay ? 'overlay' : originPayload.computationMode,
            fallbackReason: downgradeToOverlay
              ? (originPayload.fallbackReason ?? 'deferred_channel_expired')
              : originPayload.fallbackReason,
            diffStats: downgradeToOverlay ? undefined : originPayload.diffStats,
            dataText,
            headDataText,
            unchangedDataText: downgradeToOverlay ? undefined : unchangedDataText,
            addedDataText: downgradeToOverlay ? undefined : addedDataText,
            removedDataText: downgradeToOverlay ? undefined : removedDataText,
          },
          preserveCamera
        );
        return;
      }
    } catch {
      if (gen !== vstate.renderGeneration) return;
    }
    const fallbackFromIter = originPayload.fromIterationId
      ? vstate.timelineIterations.find((it) => it.id === originPayload.fromIterationId)
      : undefined;
    const fallbackToIter = originPayload.toIterationId
      ? vstate.timelineIterations.find((it) => it.id === originPayload.toIterationId)
      : undefined;
    if (
      fallbackFromIter &&
      fallbackToIter &&
      fallbackFromIter.id !== fallbackToIter.id &&
      canDiffIterationPair(fallbackFromIter, fallbackToIter) &&
      vstate.currentModelKey
    ) {
      setSpinner(false);
      await vhooks.loadIterationDiff(
        fallbackFromIter.id,
        fallbackToIter.id,
        originPayload.computationMode ?? 'csg3',
        preserveCamera
      );
      return;
    }
    if (vstate.currentProjectId) {
      setSpinner(false);
      await requestServerDiff(originPayload.headRef);
      return;
    }
    setSpinner(false);
    showEmptyState(
      'Diff Geometry Expired',
      'Deferred diff geometry is no longer cached. Re-run the diff to regenerate.'
    );
    return;
  }

  if (originPayload.deferredMeshId) {
    setSpinner(true, 'Loading full geometry...');
    try {
      const sc = await fetchDeferredSingleAsset(originPayload.deferredMeshId);
      if (gen !== vstate.renderGeneration) return;
      if (sc?.ok && typeof sc.dataText === 'string') {
        applyRenderResult(
          {
            ...originPayload,
            meshDeferred: false,
            mode: sc.mode ?? originPayload.mode,
            format: sc.format ?? originPayload.format,
            dataText: sc.dataText,
          },
          preserveCamera
        );
        return;
      }
    } catch {
      if (gen !== vstate.renderGeneration) return;
    }
  }
  if (vstate.currentProjectId || vstate.currentSourceCode) {
    await requestServerRender(preserveCamera);
    return;
  }
  setSpinner(false);
  showEmptyState(
    'Geometry Expired',
    'Deferred geometry is no longer cached. Re-run preview to regenerate.'
  );
}

export function buildRenderArgs(
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg',
  recordTrigger?: 'manual' | 'customizer_save',
  changeDescription?: string
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    displayName: vstate.currentDisplayName,
    overrides: vstate.customizerOverrides,
  };
  if (vstate.currentProjectId) {
    args.projectId = vstate.currentProjectId;
  } else {
    args.code = vstate.currentSourceCode;
  }
  if (exportFormat) {
    args.exportFormat = exportFormat;
  }
  if (recordTrigger) {
    args.recordTrigger = recordTrigger;
  }
  const normalizedDesc = normalizeIterationDescription(changeDescription);
  if (normalizedDesc) {
    args.changeDescription = normalizedDesc;
  }
  return args;
}

export async function requestServerRender(
  preserveCamera: boolean,
  recordTrigger?: 'manual' | 'customizer_save',
  changeDescription?: string,
  nonBlocking = false
): Promise<void> {
  if (!vstate.currentProjectId && !vstate.currentSourceCode) return;
  const preventOrphanInlineFork = Boolean(
    recordTrigger &&
      vstate.historyLoadedViaFileOpen &&
      !vstate.currentProjectId &&
      !vstate.timelineIsInline
  );
  const effectiveRecordTrigger = preventOrphanInlineFork ? undefined : recordTrigger;
  const gen = ++vstate.renderGeneration;
  const reqKey = `req_${gen}`;
  vstate.activeRequestKey = reqKey;
  if (!nonBlocking) {
    setSpinner(true, `Rendering ${vstate.currentDisplayName}...`, true);
  }
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        ...buildRenderArgs(undefined, effectiveRecordTrigger, changeDescription),
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('render'),
      },
    });
    if (gen !== vstate.renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, preserveCamera);
      if (preventOrphanInlineFork && sc.ok) {
        const note =
          'Rendered locally without modifying workspace history; preview via agent to record a new workspace version.';
        showActionToast('Rendered locally (preview via agent to save to workspace history)');
        appendConsoleLog({ severity: 'info', message: note });
      }
    } else if (!nonBlocking) {
      setSpinner(false);
    }
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    if (!nonBlocking) {
      setSpinner(false);
    }
    showEmptyState('Render Error', err instanceof Error ? err.message : String(err));
  }
}

export function bindDiffEvents(): void {
  vdom.btnDiff.addEventListener('click', () => {
    if (vruntime.renderer3d.isDiffMode() || vruntime.viewer2d.isDiffMode()) {
      exitDiffMode(true);
    } else {
      void requestServerDiff();
    }
  });
  vdom.btnDiffClose.addEventListener('click', () => exitDiffMode(true));
  document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.diffMode as DiffDisplayMode | undefined;
      if (mode === 'overlay' || mode === 'current' || mode === 'head') {
        setDiffUiMode(mode);
      }
    });
  });

  // Viewport Diff Mode Switcher & Live Split Wipe Curtain
  vdom.btnDiffViewSplit?.addEventListener('click', () => setDiffViewStyle('split'));
  vdom.btnDiffViewCsg?.addEventListener('click', () => setDiffViewStyle('csg'));
  vdom.btnDiffXRay?.addEventListener('click', () => vhooks.toggleXRayDisplay());
  vdom.btnSplitRightToggle?.addEventListener('click', () => toggleSplitWipeRightMode());

  const splitCurtain = vdom.splitCurtain;
  if (splitCurtain) {
    splitCurtain.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      vstate.splitCurtainDragging = true;
      splitCurtain.classList.add('dragging');
      try {
        splitCurtain.setPointerCapture(e.pointerId);
      } catch {
        // Non-fatal in minimal DOM shims
      }
      updateSplitWipeRatioFromClientX(e.clientX);
    });

    splitCurtain.addEventListener('pointermove', (e) => {
      if (!vstate.splitCurtainDragging) return;
      e.preventDefault();
      e.stopPropagation();
      updateSplitWipeRatioFromClientX(e.clientX);
    });

    const endSplitCurtainDrag = (e: PointerEvent): void => {
      if (!vstate.splitCurtainDragging) return;
      vstate.splitCurtainDragging = false;
      splitCurtain.classList.remove('dragging');
      try {
        if (splitCurtain.hasPointerCapture(e.pointerId)) {
          splitCurtain.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Non-fatal
      }
    };

    splitCurtain.addEventListener('pointerup', endSplitCurtainDrag);
    splitCurtain.addEventListener('pointercancel', endSplitCurtainDrag);

    splitCurtain.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        vstate.splitWipeRatio = Math.max(0.05, vstate.splitWipeRatio - 0.05);
        syncSplitWipeUi();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        vstate.splitWipeRatio = Math.min(0.95, vstate.splitWipeRatio + 0.05);
        syncSplitWipeUi();
      }
    });
  }
}
