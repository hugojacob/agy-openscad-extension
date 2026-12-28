// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { DiffStats, ThreeWayDiffStats } from '../../shared/geometryDiff.ts';
import type { TimelineSelection } from '../../shared/iterationHistory.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  DiffComputationMode,
  DiffDisplayMode,
  DiffLayerVisibility,
  DiffViewStyle,
  IterationSummary,
  LogEntry,
  ParameterValue,
  SplitWipeRightMode,
  StandaloneTimelineEntry,
  TimelineMetadata,
} from '../../shared/protocol.ts';
import type {
  SpatialMeasurementVector,
  SpatialPin,
  VisibleMeasurementCallout,
  VisiblePinCallout,
} from '../../shared/spatialPins.ts';
import type {
  ViewCubeFaceId,
  ViewCubeRegionId,
  ViewCubeTier,
} from '../../shared/viewCube.ts';
import type {
  CircleSpacingMode,
  KeptMeasurement,
  MeasureUnit,
  MeasureVisualSettings,
} from '../../shared/cadMeasure.ts';
import type { MeasurementState, Renderer3D } from '../../webview/renderer3d.ts';
import type { Viewer2D } from '../../webview/viewer2d.ts';
import type { ViewerRpcClient } from '../viewerRpc.ts';

export interface RenderPayload {
  ok?: boolean;
  empty?: boolean;
  isDiff?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  timedOut?: boolean;
  cacheHit?: boolean;
  depsSha256?: string;
  headRef?: string;
  error?: string;
  status?: 'ok' | 'error';
  errorSummary?: string;
  mode?: '3d' | '2d';
  format?: 'off' | 'svg' | 'stl' | '3mf';
  computationMode?: DiffComputationMode;
  fallbackReason?: string;
  displayName?: string;
  description?: string;
  sourceCode?: string;
  projectId?: string;
  modelKey?: string;
  iterationId?: string;
  fromIterationId?: string;
  toIterationId?: string;
  fromLabel?: string;
  toLabel?: string;
  fromDescription?: string;
  toDescription?: string;
  fromParameters?: CustomizerParameter[];
  fromOverrides?: Record<string, ParameterValue>;
  fromParameterState?: Record<string, ParameterValue>;
  fromParameterMetadataMissing?: boolean;
  parameters?: CustomizerParameter[];
  overrides?: Record<string, ParameterValue>;
  parameterState?: Record<string, ParameterValue>;
  parameterMetadataMissing?: boolean;
  bounds?: BoundingBox;
  triangleCount?: number;
  diffStats?: ThreeWayDiffStats | DiffStats;
  logs?: LogEntry[];
  durationMs?: number;
  dataText?: string;
  headDataText?: string;
  unchangedDataText?: string;
  addedDataText?: string;
  removedDataText?: string;
  dataBase64?: string;
  meshDeferred?: boolean;
  deferredMeshId?: string;
  headMeshDeferred?: boolean;
  deferredHeadMeshId?: string;
  unchangedMeshDeferred?: boolean;
  deferredUnchangedMeshId?: string;
  addedMeshDeferred?: boolean;
  deferredAddedMeshId?: string;
  removedMeshDeferred?: boolean;
  deferredRemovedMeshId?: string;
  timeline?: TimelineMetadata;
  standaloneTimeline?: StandaloneTimelineEntry[];
}

export interface CustomizerRenderDiffContext {
  fromLabel: string;
  toLabel: string;
  fromParameters?: CustomizerParameter[];
  fromOverrides?: Record<string, ParameterValue>;
  fromParameterState?: Record<string, ParameterValue>;
}

export interface CustomizerRenderOptions {
  missingMetadata?: boolean;
  baselineMissingMetadata?: boolean;
  versionLabel?: string;
  baselineLabel?: string;
  parameterState?: Record<string, ParameterValue>;
}

export interface CapturedSnapshot {
  pngBase64: string | null;
  snapshotPath: string | null;
}

export interface VcTriadNodeGroup {
  group: SVGGElement;
  line: SVGLineElement;
  text: SVGTextElement;
}

export interface ViewerDom {
  appEl: HTMLDivElement;
  viewportContainer: HTMLDivElement;
  canvas3d: HTMLCanvasElement;
  viewer2dEl: HTMLDivElement;
  btnRender: HTMLButtonElement;
  btnSendAgent: HTMLButtonElement;
  btnSendNewThread: HTMLButtonElement;
  btnAttach: HTMLButtonElement;
  viewMenuWrap: HTMLDivElement | null;
  btnView: HTMLButtonElement | null;
  viewPopover: HTMLDivElement | null;
  btnViewOrtho: HTMLButtonElement | null;
  btnViewShortcuts: HTMLButtonElement | null;
  btnFit: HTMLButtonElement;
  displayMenuWrap: HTMLDivElement;
  btnDisplay: HTMLButtonElement;
  displayPopover: HTMLDivElement;
  displayXRayDot: HTMLSpanElement;
  btnGrid: HTMLButtonElement;
  btnAxes: HTMLButtonElement;
  btnWireframe: HTMLButtonElement;
  btnXRay: HTMLButtonElement;
  hudTopLeftStack: HTMLDivElement | null;
  viewcubeWidget: HTMLDivElement | null;
  vcStage: HTMLDivElement | null;
  vcTriadAxes: SVGGElement | null;
  vcHomeBtn: HTMLButtonElement | null;
  vcRollCcw: HTMLButtonElement | null;
  vcRollCw: HTMLButtonElement | null;
  vcCube: HTMLDivElement | null;
  vcCaretBtn: HTMLButtonElement | null;
  vcProjLabel: HTMLSpanElement | null;
  vcHoverReadout: HTMLDivElement | null;
  vcContextMenu: HTMLDivElement | null;
  vcMenuProj: HTMLButtonElement | null;
  vcMenuFit: HTMLButtonElement | null;
  vcMenuHome: HTMLButtonElement | null;
  vcMenuShortcuts: HTMLButtonElement | null;
  toastPill: HTMLDivElement | null;
  shortcutsModal: HTMLDivElement | null;
  shortcutsGrid: HTMLDivElement | null;
  btnShortcutsClose: HTMLButtonElement | null;
  btnMeasure: HTMLButtonElement;
  btnMeasureClear: HTMLButtonElement;
  btnPin: HTMLButtonElement;
  pinCountBadge: HTMLSpanElement;
  pinLeaderSvg: SVGSVGElement;
  pinOverlay: HTMLDivElement;
  pinPopover: HTMLDivElement;
  pinPopoverBadge: HTMLSpanElement;
  pinPopoverFace: HTMLSpanElement;
  btnPinCoordsToggle: HTMLButtonElement;
  btnPinPopoverClose: HTMLButtonElement;
  pinPopoverTelemetry: HTMLDivElement;
  pinPopoverCoords: HTMLDivElement;
  pinPopoverBounds: HTMLDivElement;
  pinNoteInput: HTMLTextAreaElement;
  btnPinDelete: HTMLButtonElement;
  btnPinDone: HTMLButtonElement;
  btnPinSend: HTMLButtonElement;
  hudPins: HTMLDivElement;
  pinsStatusText: HTMLSpanElement;
  btnPinsClear: HTMLButtonElement;
  btnDiff: HTMLButtonElement;
  diffModeBar: HTMLDivElement | null;
  btnDiffViewSplit: HTMLButtonElement | null;
  btnDiffViewCsg: HTMLButtonElement | null;
  btnDiffXRay: HTMLButtonElement | null;
  diffXRayState: HTMLSpanElement | null;
  splitCurtain: HTMLDivElement | null;
  splitLabelLeft: HTMLDivElement | null;
  splitLabelRight: HTMLDivElement | null;
  splitRightWrap: HTMLDivElement | null;
  btnSplitRightToggle: HTMLButtonElement | null;
  diffDisplayModes: HTMLDivElement | null;
  hudDiff: HTMLDivElement;
  diffRefLabel: HTMLSpanElement;
  btnDiffClose: HTMLButtonElement;
  btnExportStl: HTMLButtonElement | null;
  exportSelect: HTMLSelectElement;
  btnCustomizer: HTMLButtonElement;
  btnConsole: HTMLButtonElement;
  consoleBadge: HTMLSpanElement;
  btnHistory: HTMLButtonElement | null;
  historyCountBadge: HTMLSpanElement | null;
  workspaceEl: HTMLElement | null;
  customizerDrawer: HTMLElement;
  customizerReadonlyBadge: HTMLSpanElement | null;
  customizerReadonlyBanner: HTMLDivElement | null;
  customizerMigrationBanner: HTMLDivElement | null;
  customizerMigrationText: HTMLSpanElement | null;
  customizerBody: HTMLDivElement;
  btnCustomizerReset: HTMLButtonElement;
  btnCustomizerSave: HTMLButtonElement;
  historyDrawer: HTMLElement | null;
  historyEntrypointTag: HTMLSpanElement | null;
  btnHistoryStepOlder: HTMLButtonElement | null;
  btnHistoryStepNewer: HTMLButtonElement | null;
  btnHistoryClose: HTMLButtonElement | null;
  historyCompareReadout: HTMLDivElement | null;
  historyReadoutFrom: HTMLSpanElement | null;
  historyReadoutTo: HTMLSpanElement | null;
  historySingleReadout: HTMLDivElement | null;
  historyMigrationBanner: HTMLDivElement | null;
  historyMigrationText: HTMLSpanElement | null;
  historyCheckoutBanner: HTMLDivElement | null;
  historyCheckoutText: HTMLSpanElement | null;
  hudCheckoutPill: HTMLDivElement | null;
  hudCheckoutText: HTMLSpanElement | null;
  historyDiffNotes: HTMLDivElement | null;
  timelineRangeBadge: HTMLSpanElement | null;
  timelineFollowPill: HTMLButtonElement | null;
  btnTimelineCompareToggle: HTMLButtonElement | null;
  timelineLayerChips: HTMLDivElement | null;
  historyFooterHint: HTMLSpanElement | null;
  btnTimelineRestore: HTMLButtonElement | null;
  btnTimelineClear: HTMLButtonElement | null;
  timelineTrackScroll: HTMLDivElement | null;
  timelineEmpty: HTMLDivElement | null;
  timelineTrack: HTMLDivElement | null;
  vsliderRailBg: HTMLDivElement | null;
  vsliderNodesEl: HTMLDivElement | null;
  timelineTicksEl: HTMLDivElement | null;
  timelineRangeBar: HTMLDivElement | null;
  timelineThumbFrom: HTMLButtonElement | null;
  timelineThumbTo: HTMLButtonElement | null;
  consoleDrawer: HTMLElement;
  consoleBody: HTMLDivElement;
  btnConsoleClear: HTMLButtonElement;
  btnConsoleClose: HTMLButtonElement;
  hudInfo: HTMLDivElement | null;
  hudFile: HTMLSpanElement;
  hudStats: HTMLSpanElement;
  hudChangeDesc: HTMLSpanElement | null;
  hudMeasure: HTMLDivElement;
  measureText: HTMLSpanElement;
  spinner: HTMLDivElement;
  spinnerText: HTMLSpanElement;
  btnCancelRender: HTMLButtonElement | null;
  emptyState: HTMLDivElement;
  emptyTitle: HTMLHeadingElement;
  emptyMessage: HTMLParagraphElement;
  measureOverlay: HTMLDivElement | null;
  measureKeptOverlay: HTMLDivElement | null;
  measureReticleSvg: SVGSVGElement | null;
  measureHoverPill: HTMLDivElement | null;
  measureLoupeCanvas: HTMLCanvasElement | null;
  btnMeasMode2pt: HTMLButtonElement | null;
  btnMeasModeWall: HTMLButtonElement | null;
  btnMeasModeAngle: HTMLButtonElement | null;
  btnMeasSnap: HTMLButtonElement | null;
  btnMeasLoupe: HTMLButtonElement | null;
  btnMeasUnit: HTMLButtonElement | null;
  btnMeasCopy: HTMLButtonElement | null;
  btnMeasKeep: HTMLButtonElement | null;
  btnMeasOptions: HTMLButtonElement | null;
  measOptionsPanel: HTMLDivElement | null;
  measOptLw: HTMLInputElement | null;
  measOptLwVal: HTMLSpanElement | null;
  measOptZoom: HTMLInputElement | null;
  measOptZoomVal: HTMLSpanElement | null;
  measOptProx: HTMLInputElement | null;
  measOptProxVal: HTMLSpanElement | null;
  measOptDots: HTMLInputElement | null;
  measOptDotsVal: HTMLSpanElement | null;
  btnMeasFaceReveal: HTMLButtonElement | null;
  btnMeasTether: HTMLButtonElement | null;
  btnMeasAnglePlane: HTMLButtonElement | null;
  measAxisRow: HTMLDivElement | null;
  measAxisBar: HTMLDivElement | null;
  btnMeasDelta: HTMLButtonElement | null;
  measureDetails: HTMLDivElement | null;
  measCircleSpacing: HTMLDivElement | null;
  measSavedWrap: HTMLDivElement | null;
  measSavedToggle: HTMLButtonElement | null;
  btnMeasSavedClear: HTMLButtonElement | null;
  measSavedList: HTMLDivElement | null;
}

export interface ViewerRuntime {
  viewerRpc: ViewerRpcClient;
  renderer3d: Renderer3D;
  viewer2d: Viewer2D;
}

export interface ViewerState {
  currentMode: '3d' | '2d';
  vcCurrentTier: ViewCubeTier;
  vcCurrentHoverRegion: ViewCubeRegionId | null;
  vcLastTriadOrderKey: string;
  vcToastTimer: ReturnType<typeof setTimeout> | null;
  vcRegionCells: Map<ViewCubeRegionId, HTMLButtonElement[]>;
  vcFaceEls: Map<
    ViewCubeFaceId,
    {
      el: HTMLDivElement;
      centerBtn: HTMLButtonElement;
      fullText: string;
      shortText: string;
      normal: [number, number, number];
    }
  >;
  vcTriadPool: Map<'x' | 'y' | 'z', VcTriadNodeGroup>;
  vcTriadOriginDot: SVGCircleElement | null;
  currentSourceCode: string;
  currentDisplayName: string;
  currentFileUri: string | null;
  currentProjectId: string | null;
  currentModelKey: string | null;
  currentBounds: BoundingBox | null;
  currentTriangleCount: number;
  lastModelIdentity: string;
  activeDiffStats: ThreeWayDiffStats | DiffStats | null;
  activeDiffRef: string;
  activeDiffFromLabel: string;
  activeDiffToLabel: string;
  activeDiffFromDescription: string | null;
  activeDiffToDescription: string | null;
  activeSingleDescription: string | null;
  activeDiffRangeLabel: string | null;
  activeDiffMode: DiffDisplayMode;
  activeDiffComputationMode: DiffComputationMode;
  activeDiffSurfaceCounts: {
    unchangedTriangles: number;
    addedTriangles: number;
    removedTriangles: number;
  } | null;
  activeDiffViewStyle: DiffViewStyle;
  splitWipeRatio: number;
  splitWipeRightMode: SplitWipeRightMode;
  splitCurtainDragging: boolean;
  diffLayerVisibility: DiffLayerVisibility;
  isStandaloneMode: boolean;
  isGlobalHostView: boolean;
  currentMeasurement: MeasurementState;
  renderGeneration: number;
  activeRequestKey: string | null;
  canWriteFile: boolean;
  canUpdateModelContext: boolean;
  canSendMessage: boolean;
  canSendNewThread: boolean;
  showGrid: boolean;
  showAxes: boolean;
  showWireframe: boolean;
  xrayMode: boolean;
  measureMode: boolean;
  measureUnit: MeasureUnit;
  circleSpacingMode: CircleSpacingMode;
  keptMeasurements: KeptMeasurement[];
  savedListExpanded: boolean;
  measureOptionsOpen: boolean;
  measureVisualSettings: MeasureVisualSettings;
  pinMode: boolean;
  spatialPins: SpatialPin[];
  selectedPinUid: string | null;
  pinUidCounter: number;
  pinRaycastOcclusion: Map<string, boolean>;
  isPinRaycastFresh: boolean;
  pinRaycastTimer: ReturnType<typeof setTimeout> | undefined;
  pinLimitNotice: string | null;
  pinLimitTimer: ReturnType<typeof setTimeout> | undefined;
  pinsSaveTimer: ReturnType<typeof setTimeout> | undefined;
  customizerOverrides: Record<string, ParameterValue>;
  liveCustomizerOverrides: Record<string, ParameterValue>;
  customizerOpenedByUser: boolean;
  customizerAutoOpenedForHistory: boolean;
  customizerUserDismissedWhileHistorical: boolean;
  customizerSchemaKey: string;
  customizerDebounce: ReturnType<typeof setTimeout> | undefined;
  lastCustomizerRenderArgs: {
    parameters: CustomizerParameter[];
    activeOverrides: Record<string, ParameterValue>;
    options?: CustomizerRenderOptions;
    diffCtx?: CustomizerRenderDiffContext;
  } | null;
  historyDrawerOpen: boolean;
  historyDrawerUserToggled: boolean;
  historyLoadedViaFileOpen: boolean;
  timelineIterations: IterationSummary[];
  timelineSelection: TimelineSelection | null;
  timelineHasGitHead: boolean;
  timelineIsInline: boolean;
  pendingNewIterationId: string | null;
  activeIterationId: string | null;
  latestRecordedDepsSha256: string | null;
  restoreDriftPendingIterId: string | null;
  isCheckingOutIteration: boolean;
  checkoutTargetLabel: string | null;
  timelineDraggingThumb: 'from' | 'to' | null;
  timelineDragSelection: TimelineSelection | null;
  standaloneTimelineMap: Map<string, StandaloneTimelineEntry>;
  viewerMeshCache: Map<string, { mode: '3d' | '2d'; dataText: string }>;
  viewerIterationPayloadCache: Map<string, RenderPayload>;
  viewerDiffPayloadCache: Map<string, RenderPayload>;
  isExportingStl: boolean;
  canMutateHistory: boolean;
  migratingHistoryModelKeys: Set<string>;
  failedMigrationModelKeys: Set<string>;
  pinPersistNoticeModelKeys: Set<string>;
  activeMigrationModelKey: string | null;
  lastRenderedFileMesh: { uri: string; mode: '3d' | '2d'; dataText: string } | null;
  fileOpenHydrateToken: number;
  pendingExternalPinTransition: boolean;
}

export interface ViewerHooks {
  applyMeasureVisualSettingsUpdate(partial: Partial<MeasureVisualSettings>): void;
  applyRenderResult(payload: RenderPayload, preserveCamera: boolean, isExternalToolResult?: boolean): void;
  buildPreviousIterationDiffContext(iterId: string | null): CustomizerRenderDiffContext | undefined;
  buildRenderArgs(exportFormat?: 'off' | 'stl' | '3mf' | 'svg', recordTrigger?: 'manual' | 'customizer_save', changeDescription?: string): Record<string, unknown>;
  buildSpatialMeasurementVector(state: MeasurementState): SpatialMeasurementVector;
  clearAllKeptMeasurements(): void;
  clearAllPins(persist?: boolean): void;
  clearViewerRevisionCaches(): void;
  closePinPopover(): void;
  collectVisibleMeasurementCallouts(): VisibleMeasurementCallout[];
  collectVisiblePinCallouts(): VisiblePinCallout[];
  commitTimelineSelection(sel: TimelineSelection): void;
  dispatchToAgent(mode: 'attach' | 'message' | 'new_thread', triggerButton?: HTMLButtonElement): Promise<void>;
  exitDiffMode(restoreNormal?: boolean): void;
  getVisibleViewPins(): SpatialPin[];
  handleClearInlineTimeline(): Promise<void>;
  handleRestoreSelectedIteration(): Promise<void>;
  hydrateHistoryForOpenedFile(displayName: string, sourceCode: string, expectedFileUri: string): Promise<void>;
  hydratePersistedPins(pins: SpatialPin[] | undefined): void;
  loadIterationById(iterId: string, preserveCamera: boolean): Promise<void>;
  loadIterationDiff(fromId: string, toId: string, requestedMode: DiffComputationMode, preserveCamera: boolean): Promise<void>;
  positionTimelineThumbsAndRange(): void;
  rebuildPinMarkers(): void;
  refreshTimelinePinDots(): void;
  renderCustomizerUI(
    parameters: CustomizerParameter[],
    activeOverrides?: Record<string, ParameterValue>,
    diffCtx?: CustomizerRenderDiffContext,
    options?: CustomizerRenderOptions
  ): void;
  renderHistoryDiffNotes(toIter: IterationSummary | undefined, fromIter: IterationSummary | undefined, isDiffSel: boolean): void;
  renderKeptMeasurementPills(): void;
  renderTimelineBar(scrollToActive?: boolean): void;
  requestServerRender(preserveCamera: boolean, recordTrigger?: 'manual' | 'customizer_save', changeDescription?: string, nonBlocking?: boolean): Promise<void>;
  setCheckoutProgressBanner(active: boolean, label?: string, message?: string, lockRestoreButton?: boolean): void;
  setHistoryMigrationBanner(active: boolean, legacyCount?: number, readOnlyNotice?: boolean): void;
  setCustomizerDrawerOpen(open: boolean, source: 'user' | 'history_auto'): void;
  setMeasureModeEnabled(enabled: boolean): void;
  setPinModeEnabled(enabled: boolean): void;
  syncMeasureModeForActiveViewport(mode: '2d' | '3d'): void;
  syncPinsAfterRender(wasExternal: boolean, mode: '3d' | '2d', switchedModelByTimeline?: boolean): void;
  syncTimelineFromPayload(
    payload: RenderPayload,
    isExternalToolResult: boolean
  ): { skipViewportOverwrite: boolean; slideDiffTo?: TimelineSelection; switchedModel: boolean };
  syncViewCubeModeUi(): void;
  syncViewCubeTransform(): void;
  toggleXRayDisplay(): void;
  updateCheckoutRestoreButtonState(): void;
  updateExportStlButtonState(): void;
  updateHistoricalCustomizerGuard(): void;
  updateHudChangeDescription(): void;
  updatePinOverlayPositions(runImmediateRaycast?: boolean): void;
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}
