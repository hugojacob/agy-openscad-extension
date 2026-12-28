// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { Renderer3D } from '../webview/renderer3d.ts';
import { Viewer2D } from '../webview/viewer2d.ts';
import { createViewerRpcClient } from './viewerRpc.ts';
import type { RenderPayload } from './viewer/viewerTypes.ts';
import {
  bindCustomizerEvents,
  renderCustomizerUI,
  setCustomizerDrawerOpen,
  updateHistoricalCustomizerGuard,
} from './viewer/viewerCustomizer.ts';
import {
  applyRenderResult,
  bindDiffEvents,
  buildRenderArgs,
  exitDiffMode,
  requestServerRender,
} from './viewer/viewerDiff.ts';
import { initViewerDom, vdom } from './viewer/viewerDom.ts';
import {
  bindExportEvents,
  dispatchToAgent,
  loadAntigravityFile,
  updateExportStlButtonState,
} from './viewer/viewerExport.ts';
import {
  applyMeasureVisualSettingsUpdate,
  bindMeasureEvents,
  buildSpatialMeasurementVector,
  clearAllKeptMeasurements,
  collectVisibleMeasurementCallouts,
  handleMeasurementUpdate,
  renderKeptMeasurementPills,
  setMeasureModeEnabled,
  syncMeasureModeForActiveViewport,
} from './viewer/viewerMeasure.ts';
import { handleMeasureHover, renderMeasureOverlayFrame } from './viewer/viewerMeasureOverlay.ts';
import {
  bindPinEvents,
  clearAllPins,
  closePinPopover,
  collectVisiblePinCallouts,
  getVisibleViewPins,
  handleCameraChanged,
  handleSurfacePick,
  hydratePersistedPins,
  rebuildPinMarkers,
  setPinModeEnabled,
  syncPinsAfterRender,
  updatePinOverlayPositions,
} from './viewer/viewerPins.ts';
import {
  applyHostContext,
  initViewerRuntime,
  registerViewerHooks,
  rpcNotify,
  rpcRequest,
  updateAgentDispatchVisibility,
  vruntime,
  vstate,
} from './viewer/viewerState.ts';
import {
  buildPreviousIterationDiffContext,
  commitTimelineSelection,
  handleClearInlineTimeline,
  handleRestoreSelectedIteration,
  hydrateHistoryForOpenedFile,
  loadIterationById,
  loadIterationDiff,
  setCheckoutProgressBanner,
  setHistoryMigrationBanner,
  syncTimelineFromPayload,
  updateCheckoutRestoreButtonState,
} from './viewer/viewerTimelineActions.ts';
import {
  clearViewerRevisionCaches,
  refreshTimelinePinDots,
  updateHudChangeDescription,
} from './viewer/viewerTimelineCache.ts';
import {
  bindTimelineDrawerEvents,
  positionTimelineThumbsAndRange,
  renderHistoryDiffNotes,
  renderTimelineBar,
} from './viewer/viewerTimelineRender.ts';
import {
  bindViewCubeAndViewportEvents,
  syncResponsiveViewportLayout,
  syncViewCubeModeUi,
  syncViewCubeTransform,
  toggleXRayDisplay,
} from './viewer/viewerViewCube.ts';

initViewerDom();

// Hardened MCP Apps (io.modelcontextprotocol/ui) postMessage JSON-RPC 2.0 client
const viewerRpc = createViewerRpcClient({
  defaultTimeoutMs: 60_000,
  onNotification: (method, params) => {
    if (method === 'ui/notifications/host-context-changed' && params) {
      applyHostContext(params);
    } else if (method === 'ui/notifications/tool-input') {
      const args = (params?.arguments ?? params ?? {}) as Record<string, unknown>;
      const file = args.file as { name?: string; resourceUri?: string } | undefined;
      if (file?.resourceUri) {
        void loadAntigravityFile(file.name || 'model.scad', file.resourceUri);
      }
    } else if (method === 'ui/notifications/tool-result') {
      const rawParams = params as Record<string, unknown> | undefined;
      const nestedResult = rawParams?.result as Record<string, unknown> | undefined;
      const sc = (rawParams?.structuredContent ??
        nestedResult?.structuredContent ??
        rawParams) as RenderPayload | undefined;
      if (sc && typeof sc.ok === 'boolean') {
        vstate.renderGeneration++;
        applyRenderResult(sc, false, true);
      }
    }
  },
});

const renderer3d = new Renderer3D(vdom.canvas3d, handleMeasurementUpdate);
const viewer2d = new Viewer2D(vdom.viewer2dEl);

initViewerRuntime({ viewerRpc, renderer3d, viewer2d });

registerViewerHooks({
  applyMeasureVisualSettingsUpdate,
  applyRenderResult,
  buildPreviousIterationDiffContext,
  buildRenderArgs,
  buildSpatialMeasurementVector,
  clearAllKeptMeasurements,
  clearAllPins,
  clearViewerRevisionCaches,
  closePinPopover,
  collectVisibleMeasurementCallouts,
  collectVisiblePinCallouts,
  commitTimelineSelection,
  dispatchToAgent,
  exitDiffMode,
  getVisibleViewPins,
  handleClearInlineTimeline,
  handleRestoreSelectedIteration,
  hydrateHistoryForOpenedFile,
  hydratePersistedPins,
  loadIterationById,
  loadIterationDiff,
  positionTimelineThumbsAndRange,
  rebuildPinMarkers,
  refreshTimelinePinDots,
  renderCustomizerUI,
  renderHistoryDiffNotes,
  renderKeptMeasurementPills,
  renderTimelineBar,
  requestServerRender,
  setCheckoutProgressBanner,
  setHistoryMigrationBanner,
  setCustomizerDrawerOpen,
  setMeasureModeEnabled,
  setPinModeEnabled,
  syncMeasureModeForActiveViewport,
  syncPinsAfterRender,
  syncTimelineFromPayload,
  syncViewCubeModeUi,
  syncViewCubeTransform,
  toggleXRayDisplay,
  updateCheckoutRestoreButtonState,
  updateExportStlButtonState,
  updateHistoricalCustomizerGuard,
  updateHudChangeDescription,
  updatePinOverlayPositions,
});

renderer3d.setOnSurfacePick(handleSurfacePick);
renderer3d.setOnCameraChange(handleCameraChanged);
renderer3d.setOnMeasureHover(handleMeasureHover);
renderer3d.setMeasureOverlayCallback(renderMeasureOverlayFrame);
renderer3d.setMeasureVisualSettings(vstate.measureVisualSettings);
viewer2d.setOnMeasureChange(handleMeasurementUpdate);
viewer2d.setOnMeasureHover(handleMeasureHover);

const viewerEventsAbort = new AbortController();
bindExportEvents();
bindViewCubeAndViewportEvents(viewerEventsAbort.signal);
bindMeasureEvents();
bindPinEvents();
bindDiffEvents();
bindTimelineDrawerEvents();
bindCustomizerEvents();

const resizeObserver = new ResizeObserver(() => {
  vruntime.renderer3d.resize();
  renderKeptMeasurementPills();
  syncResponsiveViewportLayout();
  positionTimelineThumbsAndRange();
});
if (vdom.appEl) {
  resizeObserver.observe(vdom.appEl);
}
resizeObserver.observe(vdom.viewportContainer);
if (vdom.timelineTicksEl) {
  resizeObserver.observe(vdom.timelineTicksEl);
}

renderer3d.setMeasureUnit(vstate.measureUnit);
syncViewCubeModeUi();
syncResponsiveViewportLayout();
syncViewCubeTransform();

let viewerDisposed = false;
function disposeViewer(): void {
  if (viewerDisposed) return;
  viewerDisposed = true;
  if (vstate.pinRaycastTimer) clearTimeout(vstate.pinRaycastTimer);
  if (vstate.pinLimitTimer) clearTimeout(vstate.pinLimitTimer);
  if (vstate.pinsSaveTimer) clearTimeout(vstate.pinsSaveTimer);
  if (vstate.customizerDebounce) clearTimeout(vstate.customizerDebounce);
  if (vstate.vcToastTimer) clearTimeout(vstate.vcToastTimer);
  vstate.lastRenderedFileMesh = null;
  vstate.failedMigrationModelKeys.clear();
  vstate.pinPersistNoticeModelKeys.clear();
  viewerEventsAbort.abort();
  viewerRpc.dispose();
  resizeObserver.disconnect();
  renderer3d.dispose();
  viewer2d.dispose();
}
window.addEventListener('pagehide', disposeViewer);
window.addEventListener('unload', disposeViewer);

// Support standalone HTML preview mode (generated for non-UI / CLI clients)
const preloadedPayload = (
  window as unknown as { __OPENSCAD_PRELOADED_PAYLOAD__?: RenderPayload }
).__OPENSCAD_PRELOADED_PAYLOAD__;

if (preloadedPayload && typeof preloadedPayload.ok === 'boolean') {
  vstate.isStandaloneMode = true;
  const prefersLight =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches;
  applyHostContext({ theme: prefersLight ? 'light' : 'dark' });
  vdom.btnRender.classList.add('hidden');
  vdom.btnSendAgent.classList.add('hidden');
  vdom.btnSendNewThread.classList.add('hidden');
  vdom.btnAttach.classList.add('hidden');
  vdom.btnCustomizer.classList.add('hidden');
  vdom.btnDiff.classList.add('hidden');
  // In standalone browser mode outside Antigravity's sandboxed iframe, local PNG download works
  vdom.exportSelect.classList.remove('hidden');
  vdom.exportSelect.disabled = false;
  vdom.exportSelect.title = 'Export PNG snapshot';
  for (const opt of Array.from(vdom.exportSelect.options)) {
    if (opt.value && opt.value !== 'png') {
      opt.hidden = true;
      opt.disabled = true;
    }
  }
  vstate.renderGeneration++;
  applyRenderResult(preloadedPayload, false, true);
} else {
  // Antigravity MCP App iframes sandbox downloads and lack a native save dialog, so hide export
  vdom.exportSelect.classList.add('hidden');
  vdom.exportSelect.disabled = true;

  // Perform MCP Apps UI handshake
  void (async () => {
    try {
      const initResult = await rpcRequest('ui/initialize', {
        appInfo: { name: 'openscad-preview', version: '1.10.0' },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
        protocolVersion: '2026-01-26',
      });
      const hostCaps = (initResult.hostCapabilities ?? {}) as Record<string, unknown>;
      const hostCtx = (initResult.hostContext ?? {}) as Record<string, unknown>;
      const agyUi = hostCtx['com.google.antigravity/ui'] as { entrypoint?: string } | undefined;
      vstate.isGlobalHostView =
        hostCtx.entrypoint === 'global' ||
        agyUi?.entrypoint === 'global' ||
        hostCtx.displayMode === 'global';

      vstate.canUpdateModelContext = Boolean(hostCaps.updateModelContext);
      const hostCapExtensions = (hostCaps.extensions ?? {}) as Record<string, unknown>;
      const hasMessageCap = Boolean(
        hostCaps.message ||
          hostCaps.sendMessage ||
          hostCaps['com.google.antigravity/message'] ||
          hostCapExtensions['com.google.antigravity/message']
      );
      vstate.canSendMessage = hasMessageCap;
      vstate.canSendNewThread = hasMessageCap;

      applyHostContext(hostCtx);
      updateAgentDispatchVisibility();
      rpcNotify('ui/notifications/initialized', {});
      rpcNotify('ui/notifications/size-changed', { height: 520 });
    } catch {
      // Allow standalone browser preview without MCP host
    }
  })();
}
