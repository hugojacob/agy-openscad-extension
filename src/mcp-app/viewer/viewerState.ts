// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { DEFAULT_MEASURE_VISUAL_SETTINGS, type MeasureUnit } from '../../shared/cadMeasure.ts';
import { DEFAULT_DIFF_LAYER_VISIBILITY } from '../../shared/iterationHistory.ts';
import type {
  DiffViewStyle,
  IterationSummary,
  LogEntry,
} from '../../shared/protocol.ts';
import { resolveHostThemeCssVars } from '../../shared/viewerTheme.ts';
import { vdom } from './viewerDom.ts';
import type {
  ViewerHooks,
  ViewerRuntime,
  ViewerState,
} from './viewerTypes.ts';

export const VIEWER_MESH_CACHE_LIMIT = 24;

function loadSavedMeasureUnit(): MeasureUnit {
  try {
    const saved = window.localStorage?.getItem('openscad.measureUnit');
    return saved === 'in' ? 'in' : 'mm';
  } catch {
    return 'mm';
  }
}

export const vstate: ViewerState = {
  currentMode: '3d',
  vcCurrentTier: 'standard',
  vcCurrentHoverRegion: null,
  vcLastTriadOrderKey: '',
  vcToastTimer: null,
  vcRegionCells: new Map(),
  vcFaceEls: new Map(),
  vcTriadPool: new Map(),
  vcTriadOriginDot: null,
  currentSourceCode: '',
  currentDisplayName: 'model.scad',
  currentFileUri: null,
  currentProjectId: null,
  currentModelKey: null,
  currentBounds: null,
  currentTriangleCount: 0,
  lastModelIdentity: '',
  activeDiffStats: null,
  activeDiffRef: 'HEAD',
  activeDiffFromLabel: 'HEAD',
  activeDiffToLabel: 'Working',
  activeDiffFromDescription: null,
  activeDiffToDescription: null,
  activeSingleDescription: null,
  activeDiffRangeLabel: null,
  activeDiffMode: 'overlay',
  activeDiffComputationMode: 'overlay',
  activeDiffSurfaceCounts: null,
  activeDiffViewStyle: 'split',
  splitWipeRatio: 0.5,
  splitWipeRightMode: 'csg',
  splitCurtainDragging: false,
  diffLayerVisibility: { ...DEFAULT_DIFF_LAYER_VISIBILITY },
  isStandaloneMode: false,
  isGlobalHostView: false,
  currentMeasurement: { p1: null, p2: null, distance: null },
  renderGeneration: 0,
  activeRequestKey: null,
  canWriteFile: false,
  canUpdateModelContext: false,
  canSendMessage: false,
  canSendNewThread: false,
  showGrid: true,
  showAxes: true,
  showWireframe: false,
  xrayMode: false,
  measureMode: false,
  measureUnit: loadSavedMeasureUnit(),
  circleSpacingMode: 'center',
  keptMeasurements: [],
  savedListExpanded: false,
  measureOptionsOpen: false,
  measureVisualSettings: {
    ...DEFAULT_MEASURE_VISUAL_SETTINGS,
    filters: { ...DEFAULT_MEASURE_VISUAL_SETTINGS.filters },
  },
  pinMode: false,
  spatialPins: [],
  selectedPinUid: null,
  pinUidCounter: 0,
  pinRaycastOcclusion: new Map(),
  isPinRaycastFresh: false,
  pinRaycastTimer: undefined,
  pinLimitNotice: null,
  pinLimitTimer: undefined,
  pinsSaveTimer: undefined,
  customizerOverrides: {},
  liveCustomizerOverrides: {},
  customizerOpenedByUser: false,
  customizerAutoOpenedForHistory: false,
  customizerUserDismissedWhileHistorical: false,
  customizerSchemaKey: '',
  customizerDebounce: undefined,
  lastCustomizerRenderArgs: null,
  historyDrawerOpen: false,
  historyDrawerUserToggled: false,
  historyLoadedViaFileOpen: false,
  timelineIterations: [],
  timelineSelection: null,
  timelineHasGitHead: false,
  timelineIsInline: false,
  pendingNewIterationId: null,
  activeIterationId: null,
  latestRecordedDepsSha256: null,
  restoreDriftPendingIterId: null,
  isCheckingOutIteration: false,
  checkoutTargetLabel: null,
  timelineDraggingThumb: null,
  timelineDragSelection: null,
  standaloneTimelineMap: new Map(),
  viewerMeshCache: new Map(),
  viewerIterationPayloadCache: new Map(),
  viewerDiffPayloadCache: new Map(),
  isExportingStl: false,
  canMutateHistory: false,
  migratingHistoryModelKeys: new Set(),
  failedMigrationModelKeys: new Set(),
  pinPersistNoticeModelKeys: new Set(),
  activeMigrationModelKey: null,
  lastRenderedFileMesh: null,
  fileOpenHydrateToken: 0,
  pendingExternalPinTransition: false,
};

export const vruntime: ViewerRuntime = {} as ViewerRuntime;
export const vhooks: ViewerHooks = {} as ViewerHooks;

export function initViewerRuntime(runtime: ViewerRuntime): void {
  Object.assign(vruntime, runtime);
}

export function registerViewerHooks(hooks: ViewerHooks): void {
  Object.assign(vhooks, hooks);
}

export function rpcRequest(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number
): Promise<Record<string, unknown>> {
  return vruntime.viewerRpc.request(method, params, timeoutMs ? { timeoutMs } : undefined);
}

export function rpcNotify(method: string, params: Record<string, unknown> = {}): void {
  vruntime.viewerRpc.notify(method, params);
}

export function updatePinCardSendButton(): void {
  const hideDispatch = vstate.isStandaloneMode || vstate.isGlobalHostView;
  const canInstantSend = !hideDispatch && (vstate.canSendMessage || vstate.canUpdateModelContext);
  vdom.btnPinSend.classList.toggle('hidden', !canInstantSend);
  if (!canInstantSend) return;
  const count = vstate.spatialPins.length;
  if (vstate.canSendMessage) {
    vdom.btnPinSend.textContent = count > 1 ? `Send All (${count}) ↵` : 'Send to Agent ↵';
  } else {
    vdom.btnPinSend.textContent = count > 1 ? `Attach (${count}) ↵` : 'Attach ↵';
  }
}

export function updateAgentDispatchVisibility(): void {
  const hideDispatch = vstate.isStandaloneMode || vstate.isGlobalHostView;
  vdom.btnAttach.classList.toggle('hidden', hideDispatch || !vstate.canUpdateModelContext);
  vdom.btnSendAgent.classList.toggle('hidden', hideDispatch || !vstate.canSendMessage);
  vdom.btnSendNewThread.classList.toggle('hidden', hideDispatch || !vstate.canSendNewThread);
  updatePinCardSendButton();
}

export function updateDisplayPopoverUi(): void {
  const is2d = vstate.currentMode === '2d';
  vdom.btnDisplay.disabled = is2d;
  if (is2d) {
    vdom.displayPopover.classList.add('hidden');
    vdom.btnDisplay.setAttribute('aria-expanded', 'false');
  }
  const menuOpen = !vdom.displayPopover.classList.contains('hidden');
  vdom.displayXRayDot.classList.toggle('hidden', !vstate.xrayMode || is2d);
  vdom.btnDisplay.classList.toggle('active', !is2d && (vstate.xrayMode || menuOpen));

  vdom.btnGrid.classList.toggle('active', vstate.showGrid);
  vdom.btnGrid.setAttribute('aria-checked', String(vstate.showGrid));
  vdom.btnAxes.classList.toggle('active', vstate.showAxes);
  vdom.btnAxes.setAttribute('aria-checked', String(vstate.showAxes));
  vdom.btnWireframe.classList.toggle('active', vstate.showWireframe);
  vdom.btnWireframe.setAttribute('aria-checked', String(vstate.showWireframe));
  vdom.btnXRay.classList.toggle('active', vstate.xrayMode);
  vdom.btnXRay.setAttribute('aria-checked', String(vstate.xrayMode));
  vhooks.syncViewCubeModeUi();
}

export function getActiveIterationSummary(): IterationSummary | null {
  if (!vstate.activeIterationId) return null;
  return vstate.timelineIterations.find((it) => it.id === vstate.activeIterationId) ?? null;
}

export function getLatestTimelineIteration(): IterationSummary | null {
  return vstate.timelineIterations.length > 0 ? vstate.timelineIterations[vstate.timelineIterations.length - 1] : null;
}

export function isViewingHistoricalIteration(): boolean {
  if (vstate.timelineIterations.length === 0 || !vstate.timelineSelection) {
    return false;
  }
  const latest = getLatestTimelineIteration();
  if (!latest) return false;
  return vstate.timelineSelection.fromId !== vstate.timelineSelection.toId || vstate.timelineSelection.toId !== latest.id;
}

export function applyHostContext(hostCtx: Record<string, unknown>): void {
  const rootStyle = document.documentElement.style;
  const styles = hostCtx.styles as { variables?: Record<string, string> } | undefined;
  const resolvedVars = resolveHostThemeCssVars(hostCtx.theme, styles?.variables);

  for (const [k, v] of Object.entries(resolvedVars)) {
    rootStyle.setProperty(k, v);
  }

  const isLightTheme = hostCtx.theme === 'light';
  document.documentElement.dataset.theme = isLightTheme ? 'light' : 'dark';
  if (document.body) {
    document.body.classList.toggle('theme-light', isLightTheme);
  }

  const agyRes = hostCtx['com.google.antigravity/resources'] as { write?: boolean } | undefined;
  if (agyRes && typeof agyRes.write === 'boolean') {
    vstate.canWriteFile = agyRes.write;
    vdom.btnCustomizerSave.classList.toggle('hidden', !vstate.canWriteFile || !vstate.currentFileUri);
    vhooks.renderTimelineBar(false);
  }

  const agyUi = hostCtx['com.google.antigravity/ui'] as { entrypoint?: string } | undefined;
  if (
    hostCtx.entrypoint !== undefined ||
    agyUi?.entrypoint !== undefined ||
    hostCtx.displayMode !== undefined
  ) {
    vstate.isGlobalHostView =
      hostCtx.entrypoint === 'global' ||
      agyUi?.entrypoint === 'global' ||
      hostCtx.displayMode === 'global';
    updateAgentDispatchVisibility();
  }

  vruntime.renderer3d.refreshThemeColors();
  vruntime.viewer2d.refreshThemeColors(isLightTheme);
  vhooks.syncViewCubeTransform();
}


export function getSupersedeKey(prefix = 'render'): string {
  const identity = vstate.currentProjectId || vstate.currentFileUri || vstate.currentDisplayName || 'model';
  return `${prefix}:${identity}`;
}


export function setSpinner(
  visible: boolean,
  text = 'Rendering with OpenSCAD WASM...',
  cancellable = false
): void {
  vdom.spinnerText.textContent = text;
  vdom.spinner.classList.toggle('hidden', !visible);
  vdom.btnRender.disabled = visible;
  vhooks.updateExportStlButtonState();
  if (vdom.btnCancelRender) {
    vdom.btnCancelRender.classList.toggle('hidden', !visible || !cancellable || vstate.isStandaloneMode);
    vdom.btnCancelRender.disabled = false;
  }
  if (!visible) {
    vstate.activeRequestKey = null;
  }
}

export function showEmptyState(title: string, msg: string): void {
  vdom.emptyTitle.textContent = title;
  vdom.emptyMessage.textContent = msg;
  vdom.emptyState.classList.remove('hidden');
  vhooks.updateExportStlButtonState();
}

export function hideEmptyState(): void {
  vdom.emptyState.classList.add('hidden');
  vhooks.updateExportStlButtonState();
}

export function renderConsoleLogs(logs: LogEntry[], extraError?: string): void {
  vdom.consoleBody.innerHTML = '';
  const all = [...logs];
  if (extraError && !all.some((l) => l.message === extraError)) {
    all.push({ severity: 'error', message: extraError });
  }
  let issues = 0;
  for (const entry of all) {
    if (entry.severity === 'error' || entry.severity === 'warning') issues++;
    const row = document.createElement('div');
    row.className = `log-row log-${entry.severity}`;
    row.textContent = entry.message;
    vdom.consoleBody.appendChild(row);
  }
  vdom.consoleBadge.textContent = String(issues);
  vdom.consoleBadge.classList.toggle('hidden', issues === 0);
}

export function appendConsoleLog(entry: LogEntry): void {
  const row = document.createElement('div');
  row.className = `log-row log-${entry.severity}`;
  row.textContent = entry.message;
  vdom.consoleBody.appendChild(row);
  if (entry.severity === 'error' || entry.severity === 'warning') {
    const prev = Number.parseInt(vdom.consoleBadge.textContent || '0', 10) || 0;
    const next = prev + 1;
    vdom.consoleBadge.textContent = String(next);
    vdom.consoleBadge.classList.remove('hidden');
  }
}

export function syncDrawerWorkspaceLayout(): void {
  const customizerOpen = !vdom.customizerDrawer.classList.contains('hidden');
  vdom.workspaceEl?.classList.toggle('dual-drawers-open', customizerOpen && vstate.historyDrawerOpen);
  vruntime.renderer3d.resize();
}


export function syncSplitWipeUi(): void {
  const isDiff = vruntime.renderer3d.isDiffMode() || vruntime.viewer2d.isDiffMode();
  vdom.viewportContainer.classList.toggle('diff-active', isDiff);
  vhooks.updateHudChangeDescription();

  if (vdom.diffModeBar) {
    vdom.diffModeBar.classList.toggle('hidden', !isDiff);
  }
  const splitEligible = isDiff && vstate.activeDiffViewStyle === 'split' && vstate.activeDiffMode === 'overlay';

  vdom.btnDiffViewSplit?.classList.toggle('active', vstate.activeDiffViewStyle === 'split');
  vdom.btnDiffViewCsg?.classList.toggle('active', vstate.activeDiffViewStyle === 'csg');
  if (vdom.btnDiffXRay) {
    const is2d = vstate.currentMode === '2d';
    vdom.btnDiffXRay.disabled = is2d;
    vdom.btnDiffXRay.classList.toggle('active', !is2d && vstate.xrayMode);
  }
  if (vdom.diffXRayState) {
    vdom.diffXRayState.textContent = vstate.currentMode === '2d' ? 'N/A' : vstate.xrayMode ? 'On' : 'Off';
  }

  vruntime.renderer3d.setSplitWipeMode(splitEligible, vstate.splitWipeRatio, vstate.splitWipeRightMode);
  vruntime.viewer2d.setSplitWipeMode(splitEligible, vstate.splitWipeRatio, vstate.splitWipeRightMode);

  if (vdom.splitCurtain) {
    vdom.splitCurtain.classList.toggle('hidden', !splitEligible);
    vdom.splitCurtain.style.left = `${(vstate.splitWipeRatio * 100).toFixed(2)}%`;
    vdom.splitCurtain.setAttribute('aria-valuenow', String(Math.round(vstate.splitWipeRatio * 100)));
  }
  if (vdom.splitLabelLeft) {
    vdom.splitLabelLeft.classList.toggle('hidden', !splitEligible);
    vdom.splitLabelLeft.textContent = `BEFORE (${vstate.activeDiffFromLabel})`;
    if (!splitEligible) {
      vdom.splitLabelLeft.style.top = '';
    }
  }
  if (vdom.splitLabelRight) {
    vdom.splitLabelRight.classList.toggle('hidden', !splitEligible);
    vdom.splitLabelRight.textContent =
      vstate.splitWipeRightMode === 'after'
        ? `AFTER (${vstate.activeDiffToLabel})`
        : vstate.activeDiffComputationMode === 'csg3'
          ? `CSG DIFF (${vstate.activeDiffToLabel})`
          : vstate.activeDiffSurfaceCounts
            ? `SURFACE DIFF (${vstate.activeDiffToLabel})`
            : `OVERLAY (${vstate.activeDiffToLabel})`;
  }
  if (vdom.splitRightWrap) {
    vdom.splitRightWrap.classList.toggle('hidden', !splitEligible);
  }
  if (vdom.btnSplitRightToggle) {
    vdom.btnSplitRightToggle.textContent =
      vstate.splitWipeRightMode === 'after'
        ? 'Clean After'
        : vstate.activeDiffComputationMode === 'csg3'
          ? 'CSG Diff'
          : vstate.activeDiffSurfaceCounts
            ? 'Surface Diff'
            : 'Overlay Diff';
  }
  if (vdom.diffDisplayModes) {
    vdom.diffDisplayModes.classList.toggle('hidden', !isDiff || splitEligible);
  }
  if (vdom.timelineLayerChips) {
    const showLayers = isDiff && (!splitEligible || vstate.splitWipeRightMode === 'csg');
    vdom.timelineLayerChips.classList.toggle('hidden', !showLayers);
  }
  updateOverlayStackOffsets();
}

export function setDiffViewStyle(style: DiffViewStyle): void {
  vstate.activeDiffViewStyle = style;
  if (style === 'split' && vstate.activeDiffMode !== 'overlay') {
    vstate.activeDiffMode = 'overlay';
    document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.diffMode === 'overlay');
    });
    vruntime.renderer3d.setDiffDisplayMode('overlay');
  }
  syncSplitWipeUi();
}

export function toggleSplitWipeRightMode(): void {
  vstate.splitWipeRightMode = vstate.splitWipeRightMode === 'csg' ? 'after' : 'csg';
  syncSplitWipeUi();
}

export function updateSplitWipeRatioFromClientX(clientX: number): void {
  const rect = vdom.viewportContainer.getBoundingClientRect();
  if (rect.width <= 0) return;
  const nextRatio = Math.max(0.05, Math.min(0.95, (clientX - rect.left) / rect.width));
  vstate.splitWipeRatio = nextRatio;
  if (vdom.splitCurtain) {
    vdom.splitCurtain.style.left = `${(vstate.splitWipeRatio * 100).toFixed(2)}%`;
    vdom.splitCurtain.setAttribute('aria-valuenow', String(Math.round(vstate.splitWipeRatio * 100)));
  }
  vruntime.renderer3d.setSplitWipeRatio(vstate.splitWipeRatio);
  vruntime.viewer2d.setSplitWipeRatio(vstate.splitWipeRatio);
}


export function showActionToast(message: string, durationMs = 1500): void {
  if (!vdom.toastPill) return;
  vdom.toastPill.textContent = message;
  vdom.toastPill.classList.add('visible');
  if (vstate.vcToastTimer) clearTimeout(vstate.vcToastTimer);
  vstate.vcToastTimer = setTimeout(() => {
    vdom.toastPill?.classList.remove('visible');
    vstate.vcToastTimer = null;
  }, durationMs);
}

export function updateOverlayStackOffsets(): void {
  const stackHeight = vdom.hudTopLeftStack ? vdom.hudTopLeftStack.offsetHeight : vdom.hudInfo?.offsetHeight ?? 0;
  const stackBottom = Math.max(48, 10 + stackHeight + 6);
  vdom.viewportContainer.style.setProperty('--hud-stack-bottom', `${stackBottom}px`);

  if (vdom.splitLabelLeft && !vdom.splitLabelLeft.classList.contains('hidden')) {
    let leftClear = stackBottom + 2;
    if (
      vdom.diffModeBar &&
      !vdom.diffModeBar.classList.contains('hidden') &&
      vdom.viewportContainer.classList.contains('vp-diff-left')
    ) {
      leftClear = Math.max(leftClear, stackBottom + vdom.diffModeBar.offsetHeight + 8);
    }
    vdom.splitLabelLeft.style.top = `${Math.max(58, leftClear)}px`;
  }
}

