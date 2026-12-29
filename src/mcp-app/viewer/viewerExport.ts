// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { extractOpenScadViewName } from '../../shared/openscadParser.ts';
import type { ExportFormat, LogEntry } from '../../shared/protocol.ts';
import {
  SNAPSHOT_MAX_WIDTH,
  formatSpatialPromptPayload,
  formatUserVisiblePinMessage,
  type HistoricalCodeDiffEntry,
} from '../../shared/spatialPins.ts';
import { vdom } from './viewerDom.ts';
import {
  getActiveIterationSummary,
  getLatestTimelineIteration,
  renderConsoleLogs,
  rpcRequest,
  setSpinner,
  showActionToast,
  showEmptyState,
  updatePinCardSendButton,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';
import {
  base64ToArrayBuffer,
  triggerBrowserDownload,
  type CapturedSnapshot,
  type RenderPayload,
} from './viewerTypes.ts';

function isViewingUnsupportedNonHeadDiffBaseline(): boolean {
  const isViewingHeadInDiff =
    (vruntime.renderer3d.isDiffMode() || vruntime.viewer2d.isDiffMode()) &&
    vstate.activeDiffMode === 'head';
  return (
    isViewingHeadInDiff &&
    !vstate.timelineSelection?.fromId &&
    vstate.activeDiffRef !== 'HEAD'
  );
}

export function getActiveExportTargetId(): string | null {
  const isViewingHeadInDiff =
    (vruntime.renderer3d.isDiffMode() || vruntime.viewer2d.isDiffMode()) && vstate.activeDiffMode === 'head';
  if (isViewingHeadInDiff) {
    if (vstate.timelineSelection?.fromId) {
      return vstate.timelineSelection.fromId;
    }
    return vstate.activeDiffRef === 'HEAD' ? 'git_head' : null;
  }
  return vstate.timelineSelection?.toId || vstate.activeIterationId;
}

export function getActiveExportIterationId(): string | null {
  const targetId = getActiveExportTargetId();
  if (!targetId) return null;
  if (targetId === 'git_head') return 'git_head';
  const latest = getLatestTimelineIteration();
  if (latest && targetId === latest.id) return null;
  return targetId;
}

export function getActiveExportVersionLabel(): string {
  const targetId = getActiveExportTargetId();
  if (targetId === 'git_head') return 'HEAD';
  if (targetId) {
    const matched = vstate.timelineIterations.find((it) => it.id === targetId);
    if (matched?.label) return matched.label;
  }
  const active = getActiveIterationSummary();
  if (active?.label) return active.label;
  const latest = getLatestTimelineIteration();
  if (latest?.label) return latest.label;
  return 'v1';
}

export function getDefaultExportStlFilename(): string {
  const stem =
    (vstate.currentDisplayName || 'model.scad')
      .replace(/\.scad$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^\.+/, '') || 'model';
  const ver =
    getActiveExportVersionLabel()
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'v1';
  const versionSuffix = stem.toLowerCase().endsWith(`_${ver.toLowerCase()}`) ? '' : `_${ver}`;
  const viewName = extractOpenScadViewName(
    vstate.currentSourceCode,
    getActiveExportIterationId() ? undefined : vstate.customizerOverrides
  );
  const viewSuffix =
    viewName && !stem.toLowerCase().endsWith(`_${viewName.toLowerCase()}`)
      ? `_${viewName}`
      : '';
  return `${stem}${versionSuffix}${viewSuffix}.stl`;
}

export function updateExportStlButtonState(): void {
  if (!vdom.btnExportStl) return;
  const hasModel = Boolean(vstate.currentProjectId || vstate.currentFileUri || vstate.currentSourceCode.trim().length > 0);
  const isEmpty = !vdom.emptyState.classList.contains('hidden');
  const shouldHide = vstate.isStandaloneMode || !hasModel || isEmpty;
  vdom.btnExportStl.classList.toggle('hidden', shouldHide);
  if (shouldHide) {
    vdom.btnExportStl.disabled = true;
    vdom.btnExportStl.classList.remove('exporting');
    vdom.btnExportStl.removeAttribute('aria-busy');
    return;
  }
  const is2d = vstate.currentMode === '2d';
  const unsupportedDiffRef = isViewingUnsupportedNonHeadDiffBaseline();
  vdom.btnExportStl.disabled = vstate.isExportingStl || is2d || unsupportedDiffRef;
  vdom.btnExportStl.classList.toggle('exporting', vstate.isExportingStl);
  vdom.btnExportStl.setAttribute('aria-busy', String(vstate.isExportingStl));

  const targetFileName = getDefaultExportStlFilename();

  if (vstate.isExportingStl) {
    vdom.btnExportStl.textContent = '';
    const spin = document.createElement('span');
    spin.className = 'btn-inline-spinner';
    spin.setAttribute('aria-hidden', 'true');
    vdom.btnExportStl.append(spin, document.createTextNode('Exporting…'));
    vdom.btnExportStl.title = `Exporting ${targetFileName} in background via OpenSCAD WASM…`;
  } else {
    vdom.btnExportStl.textContent = '\u21E9 Export STL';
    vdom.btnExportStl.title = is2d
      ? 'STL export is only available for 3D models'
      : unsupportedDiffRef
        ? `Direct STL export is unavailable when viewing non-HEAD Git ref "${vstate.activeDiffRef}"`
        : `Export ${targetFileName} to workspace (OpenSCAD WASM)`;
  }
}

export async function exportStlToWorkspace(): Promise<void> {
  if (
    vstate.isStandaloneMode ||
    vstate.currentMode === '2d' ||
    vstate.isExportingStl ||
    isViewingUnsupportedNonHeadDiffBaseline()
  ) {
    return;
  }
  if (!vstate.currentProjectId && !vstate.currentFileUri && !vstate.currentSourceCode.trim()) return;

  const baseName =
    (vstate.currentDisplayName || 'model.scad')
      .replace(/\.scad$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^\.+/, '') || 'model';
  const targetFileName = getDefaultExportStlFilename();
  const exportVersionLabel = getActiveExportVersionLabel();
  const exportIterationId = getActiveExportIterationId();
  const canAskAgentForWorkspace = Boolean(
    !vstate.currentProjectId && vstate.currentFileUri && vstate.canSendMessage && !vstate.isGlobalHostView
  );

  // Run completely non-blocking in background WASM worker: never cover the 3D viewport with #spinner
  vstate.isExportingStl = true;
  updateExportStlButtonState();
  showActionToast(`Exporting ${targetFileName}…`);
  try {
    const args: Record<string, unknown> = {
      action: 'export',
      exportFormat: 'stl',
      displayName: vstate.currentDisplayName || `${baseName}.scad`,
    };
    if (exportIterationId || vstate.timelineIterations.length > 0) {
      args.versionLabel = exportVersionLabel;
    }
    if (exportIterationId) {
      args.iterationId = exportIterationId;
    }
    if (vstate.currentProjectId) {
      args.projectId = vstate.currentProjectId;
    } else if (vstate.currentSourceCode) {
      args.code = vstate.currentSourceCode;
    }
    if (vstate.currentModelKey) {
      args.modelKey = vstate.currentModelKey;
    }
    if (!exportIterationId && Object.keys(vstate.customizerOverrides).length > 0) {
      args.overrides = vstate.customizerOverrides;
    }
    if (canAskAgentForWorkspace) {
      args.requireWorkspace = true;
    }

    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: args,
    });

    const sc = (res.structuredContent ?? {}) as {
      ok?: boolean;
      needsWorkspacePath?: boolean;
      outputPath?: string;
      byteSize?: number;
      savedToWorkspace?: boolean;
      error?: string;
      logs?: LogEntry[];
    };

    if (sc.needsWorkspacePath && vstate.canSendMessage && !vstate.isGlobalHostView) {
      try {
        await rpcRequest('ui/message', {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Export ${vstate.currentDisplayName || `${baseName}.scad`} to ${targetFileName} in the workspace using export_openscad (OpenSCAD WASM).`,
            },
          ],
        });
        showActionToast(`Requested ${targetFileName} export via OpenSCAD WASM`);
      } catch (msgErr) {
        const msg = msgErr instanceof Error ? msgErr.message : String(msgErr);
        renderConsoleLogs([], `STL export request failed: ${msg}`);
        showActionToast('STL export failed — see Console');
      }
      return;
    }

    if (!sc.ok || typeof sc.outputPath !== 'string') {
      const errMsg = sc.error || 'Failed to export STL.';
      renderConsoleLogs(sc.logs ?? [], errMsg);
      showActionToast(`STL export failed: ${errMsg}`);
      return;
    }

    const savedFileName = sc.outputPath.split(/[\\/]/).pop() || targetFileName;
    const sizeText =
      typeof sc.byteSize === 'number'
        ? sc.byteSize < 1024
          ? `${sc.byteSize} B`
          : sc.byteSize < 1024 * 1024
            ? `${(sc.byteSize / 1024).toFixed(1)} KiB`
            : `${(sc.byteSize / (1024 * 1024)).toFixed(2)} MiB`
        : '';
    const infoLog: LogEntry = {
      severity: 'info',
      message: `Exported STL -> ${sc.outputPath}${sizeText ? ` (${sizeText})` : ''}`,
    };
    renderConsoleLogs([...(sc.logs ?? []), infoLog]);
    showActionToast(
      sizeText ? `Saved ${savedFileName} (${sizeText})` : `Saved ${savedFileName}`
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    renderConsoleLogs([], `STL export failed: ${errMsg}`);
    showActionToast('STL export failed — see Console');
  } finally {
    vstate.isExportingStl = false;
    updateExportStlButtonState();
  }
}

export async function triggerExport(format: ExportFormat): Promise<void> {
  const baseName = vstate.currentDisplayName.replace(/\.scad$/i, '');
  if (format === 'png') {
    try {
      const b64 =
        vstate.currentMode === '2d'
          ? await vruntime.viewer2d.capturePngBase64(SNAPSHOT_MAX_WIDTH)
          : vhooks.getVisibleViewPins().length > 0
            ? vruntime.renderer3d.captureAnnotatedPngBase64(
                vhooks.collectVisiblePinCallouts(),
                SNAPSHOT_MAX_WIDTH,
                vhooks.collectVisibleMeasurementCallouts()
              )
            : vruntime.renderer3d.capturePngBase64(SNAPSHOT_MAX_WIDTH);
      triggerBrowserDownload(
        new Blob([base64ToArrayBuffer(b64)], { type: 'image/png' }),
        `${baseName}.png`
      );
    } catch (err) {
      renderConsoleLogs([], `PNG export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  if (!vstate.currentProjectId && !vstate.currentSourceCode) return;
  setSpinner(true, `Exporting ${format.toUpperCase()}...`);
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: vhooks.buildRenderArgs(format),
    });
    setSpinner(false);
    const sc = res.structuredContent as RenderPayload | undefined;
    if (!sc?.ok) {
      renderConsoleLogs(sc?.logs ?? [], sc?.error || `Failed to export ${format.toUpperCase()}.`);
      return;
    }
    const mimeMap: Record<'stl' | 'off' | '3mf' | 'svg', string> = {
      stl: 'model/stl',
      off: 'text/plain',
      '3mf': 'model/3mf',
      svg: 'image/svg+xml',
    };
    const blob = sc.dataBase64
      ? new Blob([base64ToArrayBuffer(sc.dataBase64)], { type: mimeMap[format] })
      : new Blob([sc.dataText ?? ''], { type: mimeMap[format] });
    triggerBrowserDownload(blob, `${baseName}.${format}`);
  } catch (err) {
    setSpinner(false);
    renderConsoleLogs([], `Export failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const MAX_INLINE_MESSAGE_PNG_B64_CHARS = 750_000;

export async function captureAndSaveSnapshot(): Promise<CapturedSnapshot> {
  if (vstate.isStandaloneMode) {
    return { pngBase64: null, snapshotPath: null };
  }
  let pngBase64: string | null = null;
  try {
    const captured =
      vstate.currentMode === '2d'
        ? await vruntime.viewer2d.capturePngBase64(SNAPSHOT_MAX_WIDTH)
        : vruntime.renderer3d.captureAnnotatedPngBase64(
            vhooks.collectVisiblePinCallouts(),
            SNAPSHOT_MAX_WIDTH,
            vhooks.collectVisibleMeasurementCallouts()
          );
    pngBase64 = captured || null;
  } catch {
    // Gracefully fall back to text-only dispatch (e.g. when 2D sandbox CSP blocks blob rasterization)
    return { pngBase64: null, snapshotPath: null };
  }

  if (!pngBase64) {
    return { pngBase64: null, snapshotPath: null };
  }

  const iterationLabel = vstate.activeDiffRangeLabel || getActiveIterationSummary()?.label || undefined;

  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'save_snapshot',
        projectId: vstate.currentProjectId ?? undefined,
        displayName: vstate.currentDisplayName,
        iterationLabel,
        pngBase64,
      },
    });
    const sc = res.structuredContent as { ok?: boolean; snapshotPath?: string } | undefined;
    if (sc?.ok && typeof sc.snapshotPath === 'string') {
      return { pngBase64, snapshotPath: sc.snapshotPath };
    }
  } catch {
    // Keep captured PNG in memory even if disk save fails
  }
  return { pngBase64, snapshotPath: null };
}

export function flashButtonLabel(
  button: HTMLButtonElement,
  tempText: string,
  restoreText: string,
  afterRestore?: () => void
): void {
  button.textContent = tempText;
  setTimeout(() => {
    button.textContent = restoreText;
    afterRestore?.();
  }, 1500);
}

export async function sendUiMessageWithOptionalImage(params: {
  text: string;
  fallbackText?: string;
  pngBase64: string | null;
  targetNewThread: boolean;
}): Promise<void> {
  const meta = params.targetNewThread
    ? { 'com.google.antigravity/message': { target: 'new' } }
    : undefined;

  const canInlineImage =
    Boolean(params.pngBase64) &&
    (params.pngBase64?.length ?? 0) <= MAX_INLINE_MESSAGE_PNG_B64_CHARS;

  if (canInlineImage && params.pngBase64) {
    const withImage: Record<string, unknown> = {
      role: 'user',
      content: [
        { type: 'image', data: params.pngBase64, mimeType: 'image/png' },
        { type: 'text', text: params.text },
      ],
    };
    if (meta) withImage._meta = meta;
    try {
      await rpcRequest('ui/message', withImage);
      return;
    } catch {
      // Host may reject image blocks in ui/message — retry cleanly with text-only fallback
    }
  }

  const textOnly: Record<string, unknown> = {
    role: 'user',
    content: [{ type: 'text', text: params.fallbackText ?? params.text }],
  };
  if (meta) textOnly._meta = meta;
  await rpcRequest('ui/message', textOnly);
}

export async function fetchHistoricalPinCodeDiffs(): Promise<HistoricalCodeDiffEntry[]> {
  if (vstate.isStandaloneMode || !vstate.currentModelKey || vstate.spatialPins.length === 0) {
    return [];
  }
  const latest = getLatestTimelineIteration();
  const iterIds = new Set<string>();
  for (const pin of vstate.spatialPins) {
    if (pin.iterationId && (!latest || pin.iterationId !== latest.id)) {
      iterIds.add(pin.iterationId);
    }
  }
  if (vstate.timelineSelection && vstate.timelineSelection.fromId !== vstate.timelineSelection.toId) {
    if (!latest || vstate.timelineSelection.fromId !== latest.id) {
      iterIds.add(vstate.timelineSelection.fromId);
    }
  }
  if (iterIds.size === 0) {
    return [];
  }
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'get_iteration_diff_context',
        modelKey: vstate.currentModelKey,
        iterationIds: [...iterIds],
        targetIterationId: latest?.id,
        projectId: vstate.currentProjectId ?? undefined,
      },
    });
    const sc = res.structuredContent as
      | {
          ok?: boolean;
          diffs?: Array<{ iterationLabel?: string; targetLabel?: string; unifiedDiff?: string }>;
        }
      | undefined;
    if (!sc?.ok || !Array.isArray(sc.diffs)) {
      return [];
    }
    return sc.diffs
      .filter((d) => typeof d.unifiedDiff === 'string' && d.unifiedDiff.length > 0)
      .map((d) => ({
        iterationLabel: d.iterationLabel || 'historical',
        targetLabel: d.targetLabel || latest?.label || 'latest',
        unifiedDiff: d.unifiedDiff || '',
      }));
  } catch {
    return [];
  }
}

export async function dispatchToAgent(
  mode: 'attach' | 'message' | 'new_thread',
  triggerButton?: HTMLButtonElement
): Promise<void> {
  if (vstate.isStandaloneMode || vstate.isGlobalHostView) return;
  if (mode === 'attach' && !vstate.canUpdateModelContext) return;
  if (mode === 'message' && !vstate.canSendMessage) return;
  if (mode === 'new_thread' && !vstate.canSendNewThread) return;

  const button =
    triggerButton ??
    (mode === 'attach'
      ? vdom.btnAttach
      : mode === 'new_thread'
        ? vdom.btnSendNewThread
        : vdom.btnSendAgent);
  const idleLabel = button.textContent || 'Send to Agent';

  button.disabled = true;
  try {
    const [{ pngBase64, snapshotPath }, historicalCodeDiffs] = await Promise.all([
      captureAndSaveSnapshot(),
      fetchHistoricalPinCodeDiffs(),
    ]);
    const activeIter = getActiveIterationSummary();
    const spatialMeasurement = vhooks.buildSpatialMeasurementVector(vstate.currentMeasurement);
    const modeKeptMeasurements = vstate.keptMeasurements.filter(
      (km) => Boolean(km.is2d) === (vstate.currentMode === '2d')
    );
    const fullTelemetryText = formatSpatialPromptPayload({
      displayName: vstate.currentDisplayName,
      mode: vstate.currentMode,
      bounds: vstate.currentBounds,
      triangleCount: vstate.currentTriangleCount,
      cameraPose: vstate.currentMode === '3d' ? vruntime.renderer3d.getCameraPoseSummary() : null,
      pins: vstate.spatialPins,
      overrides: vstate.customizerOverrides,
      measurement: spatialMeasurement,
      keptMeasurements: modeKeptMeasurements.length > 0 ? modeKeptMeasurements : undefined,
      xrayMode: vstate.currentMode === '3d' && vruntime.renderer3d.isXRayActive(),
      snapshotPath,
      activeIterationLabel: activeIter?.label,
      diffRangeLabel: vstate.activeDiffRangeLabel ?? undefined,
      historicalCodeDiffs: historicalCodeDiffs.length > 0 ? historicalCodeDiffs : undefined,
    });

    if (mode === 'attach') {
      await rpcRequest('ui/update-model-context', {
        content: [{ type: 'text', text: fullTelemetryText }],
      });
      if (triggerButton === vdom.btnPinSend) {
        vhooks.closePinPopover();
      }
      flashButtonLabel(button, 'Attached ✓', idleLabel, () => updatePinCardSendButton());
      return;
    }

    if (mode === 'message') {
      // Step 1: Silently inject full CAD telemetry & historical .scad diffs into hidden model context
      let hiddenContextSent = false;
      if (vstate.canUpdateModelContext) {
        try {
          await rpcRequest('ui/update-model-context', {
            content: [{ type: 'text', text: fullTelemetryText }],
          });
          hiddenContextSent = true;
        } catch {
          hiddenContextSent = false;
        }
      }

      // Step 2: Post only the annotated snapshot + concise pin text into the user's visible chat
      const cleanVisibleText = formatUserVisiblePinMessage({
        displayName: vstate.currentDisplayName,
        pins: vstate.spatialPins,
        measurement: spatialMeasurement,
        snapshotPath,
        includeSnapshotPathFallback: false,
      });
      const cleanFallbackText = formatUserVisiblePinMessage({
        displayName: vstate.currentDisplayName,
        pins: vstate.spatialPins,
        measurement: spatialMeasurement,
        snapshotPath,
        includeSnapshotPathFallback: true,
      });

      try {
        await sendUiMessageWithOptionalImage({
          text: hiddenContextSent ? cleanVisibleText : fullTelemetryText,
          fallbackText: hiddenContextSent ? cleanFallbackText : fullTelemetryText,
          pngBase64,
          targetNewThread: false,
        });
        if (triggerButton === vdom.btnPinSend) {
          vhooks.closePinPopover();
        }
        flashButtonLabel(button, 'Sent ✓', idleLabel, () => updatePinCardSendButton());
      } catch {
        if (hiddenContextSent) {
          if (triggerButton === vdom.btnPinSend) {
            vhooks.closePinPopover();
          }
          flashButtonLabel(button, 'Attached ✓', idleLabel, () => updatePinCardSendButton());
        }
      }
      return;
    }

    // New Thread does not inherit prior thread's ui/update-model-context, so include full context
    try {
      await sendUiMessageWithOptionalImage({
        text: fullTelemetryText,
        fallbackText: fullTelemetryText,
        pngBase64,
        targetNewThread: true,
      });
      flashButtonLabel(button, 'Sent ✓', idleLabel);
    } catch {
      if (vstate.canUpdateModelContext) {
        await rpcRequest('ui/update-model-context', {
          content: [{ type: 'text', text: fullTelemetryText }],
        });
        flashButtonLabel(button, 'Attached ✓', idleLabel);
      }
    }
  } catch {
    // Host does not support this dispatch method
  } finally {
    button.disabled = false;
  }
}

export async function loadAntigravityFile(name: string, resourceUri: string): Promise<void> {
  const gen = ++vstate.renderGeneration;
  vstate.currentFileUri = resourceUri;
  vstate.currentProjectId = null;
  vstate.currentModelKey = null;
  vstate.currentDisplayName = name;
  vstate.canMutateHistory = false;
  vstate.lastRenderedFileMesh = null;
  vstate.activeMigrationModelKey = null;
  vstate.fileOpenHydrateToken++;
  vstate.timelineIterations = [];
  vstate.timelineSelection = null;
  vstate.pendingNewIterationId = null;
  vstate.activeIterationId = null;
  vstate.activeDiffRangeLabel = null;
  vstate.activeDiffFromDescription = null;
  vstate.activeDiffToDescription = null;
  vstate.activeSingleDescription = null;
  vstate.restoreDriftPendingIterId = null;
  vstate.historyLoadedViaFileOpen = false;
  vstate.historyDrawerUserToggled = false;
  vhooks.setHistoryMigrationBanner(false);
  vhooks.clearViewerRevisionCaches();
  vhooks.clearAllPins(false);
  vhooks.clearAllKeptMeasurements();
  vhooks.renderTimelineBar(false);
  vstate.lastModelIdentity = resourceUri;
  vdom.hudFile.textContent = name;
  vhooks.updateHudChangeDescription();
  setSpinner(true, `Loading ${name}...`);
  try {
    const res = await rpcRequest('resources/read', { uri: resourceUri });
    if (gen !== vstate.renderGeneration) return;
    const contents = (res.contents as Array<{ text?: string; blob?: string }> | undefined) ?? [];
    const first = contents[0];
    if (first?.text !== undefined) {
      vstate.currentSourceCode = first.text;
    } else if (first?.blob) {
      vstate.currentSourceCode = new TextDecoder('utf-8').decode(base64ToArrayBuffer(first.blob));
    } else {
      throw new Error('File content was empty.');
    }
    if (vstate.customizerDebounce) {
      clearTimeout(vstate.customizerDebounce);
      vstate.customizerDebounce = undefined;
    }
    vstate.customizerOverrides = {};
    vstate.liveCustomizerOverrides = {};
    vstate.customizerUserDismissedWhileHistorical = false;
    vstate.customizerSchemaKey = '';
    // Match & hydrate persisted Design History immediately in parallel with WASM render
    void vhooks.hydrateHistoryForOpenedFile(name, vstate.currentSourceCode, resourceUri);
    await vhooks.requestServerRender(false);
  } catch (err) {
    if (gen !== vstate.renderGeneration) return;
    setSpinner(false);
    showEmptyState('Failed to Open File', err instanceof Error ? err.message : String(err));
  }
}


export function bindExportEvents(): void {
  vdom.btnRender.addEventListener('click', () => {
    // Always re-render latest workspace/inline source and record as manual iteration
    vstate.pendingNewIterationId = null;
    vstate.restoreDriftPendingIterId = null;
    void vhooks.requestServerRender(true, 'manual');
  });
  vdom.btnCancelRender?.addEventListener('click', () => {
    const keyToCancel = vstate.activeRequestKey;
    vstate.renderGeneration++;
    setSpinner(false);
    vhooks.setCheckoutProgressBanner(false, undefined, undefined, false);
    vdom.hudStats.textContent = 'Render cancelled';
    void rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'cancel',
        requestKey: keyToCancel ?? undefined,
      },
    }).catch(() => {
      // Ignore cancel transport error if render already completed
    });
  });
  vdom.btnSendAgent.addEventListener('click', () => void dispatchToAgent('message'));
  vdom.btnSendNewThread.addEventListener('click', () => void dispatchToAgent('new_thread'));
  vdom.btnAttach.addEventListener('click', () => void dispatchToAgent('attach'));

  vdom.btnExportStl?.addEventListener('click', () => {
    void exportStlToWorkspace();
  });

  vdom.exportSelect.addEventListener('change', () => {
    const fmt = vdom.exportSelect.value as ExportFormat | '';
    vdom.exportSelect.value = '';
    if (fmt) void triggerExport(fmt);
  });
}
