// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  computeDiffStats,
  computeThreeWayDiffStats,
  computeTriangleSetMeshDiff,
  formatDiffHudStats,
  formatSurfaceDiffHudStats,
  formatThreeWayDiffHudStats,
  type DiffStats,
  type ThreeWayDiffStats,
} from '../shared/geometryDiff.ts';
import {
  buildIterationParameterSnapshot,
  canDiffIterationPair,
  clampVerticalCompareDragIndex,
  countDiffableIterations,
  DEFAULT_DIFF_LAYER_VISIBILITY,
  diffIterationParameters,
  findDistinctComparePairForAnchor,
  findNextDiffableDescIndex,
  formatIterationCardDelta,
  formatIterationTriggerBadge,
  formatParameterStateValue,
  formatRelativeTimestamp,
  isDiffableIteration,
  normalizeIterationDescription,
  resolveNextTimelineSelection,
  STANDALONE_MAX_ITERATIONS,
  toDisplayDescendingIterations,
  type TimelineSelection,
} from '../shared/iterationHistory.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import {
  applyCustomizerValuesToSource,
  extractOpenScadViewName,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CameraPreset,
  CustomizerParameter,
  DiffComputationMode,
  DiffDisplayMode,
  DiffLayerVisibility,
  DiffViewStyle,
  ExportFormat,
  IterationParameterEntry,
  IterationSummary,
  LogEntry,
  ParameterDiffItem,
  ParameterValue,
  SplitWipeRightMode,
  StandaloneTimelineEntry,
  TimelineMetadata,
} from '../shared/protocol.ts';
import {
  classifyCardinalFace,
  computeBoundsOffsets,
  computeCalloutLeaderGeometry,
  computeIdlePinTagOffset,
  formatPinProvenanceTag,
  formatSpatialPromptPayload,
  formatUserVisiblePinMessage,
  MAX_SPATIAL_PINS,
  projectWorldToScreen,
  SNAPSHOT_MAX_WIDTH,
  summarizePinCountsByIteration,
  type HistoricalCodeDiffEntry,
  type SpatialPin,
  type VisibleMeasurementCallout,
  type VisiblePinCallout,
} from '../shared/spatialPins.ts';
import { resolveHostThemeCssVars } from '../shared/viewerTheme.ts';
import {
  vcComputeCameraBasis,
  vcComputeCssMatrix3d,
  vcComputeFaceShade,
  vcComputePoleRollTarget,
  vcComputeViewportTier,
  vcIsPoleView,
  vcProjectTriadAxes,
  vcResolveEffectiveRegion,
  VIEWCUBE_FACE_TOPOLOGY,
  VIEWCUBE_PRESET_TO_REGION,
  VIEWCUBE_REGIONS,
  type ViewCubeFaceId,
  type ViewCubeRegionId,
  type ViewCubeTier,
} from '../shared/viewCube.ts';
import {
  cycleAxisLock,
  cycleMeasureSubMode,
  DEFAULT_MEASURE_VISUAL_SETTINGS,
  formatMeasureLength,
  MAX_KEPT_MEASUREMENTS,
  nextKeptMeasurementId,
  type CircleSpacingMode,
  type KeptMeasurement,
  type MeasureAxisLock,
  type MeasureSnapFilters,
  type MeasureSubMode,
  type MeasureUnit,
  type MeasureVisualSettings,
} from '../shared/cadMeasure.ts';
import {
  resolveViewportShortcut,
  VIEWPORT_SHORTCUT_CATALOG,
  type ViewportShortcutAction,
} from '../shared/viewportShortcuts.ts';
import {
  Renderer3D,
  type MeasureHoverState,
  type MeasurementState,
  type MeasureOverlayFrame,
  type SurfacePickResult,
} from '../webview/renderer3d.ts';
import { Viewer2D } from '../webview/viewer2d.ts';
import { createViewerRpcClient } from './viewerRpc.ts';

interface RenderPayload {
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
        renderGeneration++;
        applyRenderResult(sc, false, true);
      }
    }
  },
});

function rpcRequest(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number
): Promise<Record<string, unknown>> {
  return viewerRpc.request(method, params, timeoutMs ? { timeoutMs } : undefined);
}

function rpcNotify(method: string, params: Record<string, unknown> = {}): void {
  viewerRpc.notify(method, params);
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}

// DOM Elements
const appEl = document.getElementById('app') as HTMLDivElement;
const viewportContainer = document.getElementById('viewport-container') as HTMLDivElement;
const canvas3d = document.getElementById('canvas3d') as HTMLCanvasElement;
const viewer2dEl = document.getElementById('viewer2d') as HTMLDivElement;
const btnRender = document.getElementById('btn-render') as HTMLButtonElement;
const btnSendAgent = document.getElementById('btn-send-agent') as HTMLButtonElement;
const btnSendNewThread = document.getElementById('btn-send-new-thread') as HTMLButtonElement;
const btnAttach = document.getElementById('btn-attach') as HTMLButtonElement;
const viewMenuWrap = document.getElementById('view-menu-wrap') as HTMLDivElement | null;
const btnView = document.getElementById('btn-view') as HTMLButtonElement | null;
const viewPopover = document.getElementById('view-popover') as HTMLDivElement | null;
const btnViewOrtho = document.getElementById('btn-view-ortho') as HTMLButtonElement | null;
const btnViewShortcuts = document.getElementById('btn-view-shortcuts') as HTMLButtonElement | null;
const btnFit = document.getElementById('btn-fit') as HTMLButtonElement;
const displayMenuWrap = document.getElementById('display-menu-wrap') as HTMLDivElement;
const btnDisplay = document.getElementById('btn-display') as HTMLButtonElement;
const displayPopover = document.getElementById('display-popover') as HTMLDivElement;
const displayXRayDot = document.getElementById('display-xray-dot') as HTMLSpanElement;
const btnGrid = document.getElementById('btn-grid') as HTMLButtonElement;
const btnAxes = document.getElementById('btn-axes') as HTMLButtonElement;
const btnWireframe = document.getElementById('btn-wireframe') as HTMLButtonElement;
const btnXRay = document.getElementById('btn-xray') as HTMLButtonElement;
const hudTopLeftStack = document.getElementById('hud-top-left-stack') as HTMLDivElement | null;
const viewcubeWidget = document.getElementById('viewcube-widget') as HTMLDivElement | null;
const vcStage = document.getElementById('vc-stage') as HTMLDivElement | null;
const vcTriadAxes = document.getElementById('vc-triad-axes') as unknown as SVGGElement | null;
const vcHomeBtn = document.getElementById('vc-home-btn') as HTMLButtonElement | null;
const vcRollCcw = document.getElementById('vc-roll-ccw') as HTMLButtonElement | null;
const vcRollCw = document.getElementById('vc-roll-cw') as HTMLButtonElement | null;
const vcCube = document.getElementById('vc-cube') as HTMLDivElement | null;
const vcCaretBtn = document.getElementById('vc-caret-btn') as HTMLButtonElement | null;
const vcProjLabel = document.getElementById('vc-proj-label') as HTMLSpanElement | null;
const vcHoverReadout = document.getElementById('vc-hover-readout') as HTMLDivElement | null;
const vcContextMenu = document.getElementById('vc-context-menu') as HTMLDivElement | null;
const vcMenuProj = document.getElementById('vc-menu-proj') as HTMLButtonElement | null;
const vcMenuFit = document.getElementById('vc-menu-fit') as HTMLButtonElement | null;
const vcMenuHome = document.getElementById('vc-menu-home') as HTMLButtonElement | null;
const vcMenuShortcuts = document.getElementById('vc-menu-shortcuts') as HTMLButtonElement | null;
const toastPill = document.getElementById('toast-pill') as HTMLDivElement | null;
const shortcutsModal = document.getElementById('shortcuts-modal') as HTMLDivElement | null;
const shortcutsGrid = document.getElementById('shortcuts-grid') as HTMLDivElement | null;
const btnShortcutsClose = document.getElementById('btn-shortcuts-close') as HTMLButtonElement | null;
const btnMeasure = document.getElementById('btn-measure') as HTMLButtonElement;
const btnMeasureClear = document.getElementById('btn-measure-clear') as HTMLButtonElement;
const btnPin = document.getElementById('btn-pin') as HTMLButtonElement;
const pinCountBadge = document.getElementById('pin-count-badge') as HTMLSpanElement;
const pinLeaderSvg = document.getElementById('pin-leader-svg') as unknown as SVGSVGElement;
const pinOverlay = document.getElementById('pin-overlay') as HTMLDivElement;
const pinPopover = document.getElementById('pin-popover') as HTMLDivElement;
const pinPopoverBadge = document.getElementById('pin-popover-badge') as HTMLSpanElement;
const pinPopoverFace = document.getElementById('pin-popover-face') as HTMLSpanElement;
const btnPinCoordsToggle = document.getElementById('btn-pin-coords-toggle') as HTMLButtonElement;
const btnPinPopoverClose = document.getElementById('btn-pin-popover-close') as HTMLButtonElement;
const pinPopoverTelemetry = document.getElementById('pin-popover-telemetry') as HTMLDivElement;
const pinPopoverCoords = document.getElementById('pin-popover-coords') as HTMLDivElement;
const pinPopoverBounds = document.getElementById('pin-popover-bounds') as HTMLDivElement;
const pinNoteInput = document.getElementById('pin-note-input') as HTMLTextAreaElement;
const btnPinDelete = document.getElementById('btn-pin-delete') as HTMLButtonElement;
const btnPinDone = document.getElementById('btn-pin-done') as HTMLButtonElement;
const btnPinSend = document.getElementById('btn-pin-send') as HTMLButtonElement;
const hudPins = document.getElementById('hud-pins') as HTMLDivElement;
const pinsStatusText = document.getElementById('pins-status-text') as HTMLSpanElement;
const btnPinsClear = document.getElementById('btn-pins-clear') as HTMLButtonElement;
const btnDiff = document.getElementById('btn-diff') as HTMLButtonElement;
const diffModeBar = document.getElementById('diff-mode-bar') as HTMLDivElement | null;
const btnDiffViewSplit = document.getElementById('btn-diff-view-split') as HTMLButtonElement | null;
const btnDiffViewCsg = document.getElementById('btn-diff-view-csg') as HTMLButtonElement | null;
const btnDiffXRay = document.getElementById('btn-diff-xray') as HTMLButtonElement | null;
const diffXRayState = document.getElementById('diff-xray-state') as HTMLSpanElement | null;
const splitCurtain = document.getElementById('split-curtain') as HTMLDivElement | null;
const splitLabelLeft = document.getElementById('split-label-left') as HTMLDivElement | null;
const splitLabelRight = document.getElementById('split-label-right') as HTMLDivElement | null;
const splitRightWrap = document.getElementById('split-right-wrap') as HTMLDivElement | null;
const btnSplitRightToggle = document.getElementById('btn-split-right-toggle') as HTMLButtonElement | null;
const diffDisplayModes = document.getElementById('diff-display-modes') as HTMLDivElement | null;
const hudDiff = document.getElementById('hud-diff') as HTMLDivElement;
const diffRefLabel = document.getElementById('diff-ref-label') as HTMLSpanElement;
const btnDiffClose = document.getElementById('btn-diff-close') as HTMLButtonElement;
const btnExportStl = document.getElementById('btn-export-stl') as HTMLButtonElement | null;
const exportSelect = document.getElementById('export-select') as HTMLSelectElement;
const btnCustomizer = document.getElementById('btn-customizer') as HTMLButtonElement;
const btnConsole = document.getElementById('btn-console') as HTMLButtonElement;
const consoleBadge = document.getElementById('console-badge') as HTMLSpanElement;
const btnHistory = document.getElementById('btn-history') as HTMLButtonElement | null;
const historyCountBadge = document.getElementById('history-count-badge') as HTMLSpanElement | null;
const workspaceEl = document.getElementById('workspace') as HTMLElement | null;
const customizerDrawer = document.getElementById('customizer-drawer') as HTMLElement;
const customizerReadonlyBadge = document.getElementById(
  'customizer-readonly-badge'
) as HTMLSpanElement | null;
const customizerReadonlyBanner = document.getElementById(
  'customizer-readonly-banner'
) as HTMLDivElement | null;
const customizerMigrationBanner = document.getElementById(
  'customizer-migration-banner'
) as HTMLDivElement | null;
const customizerMigrationText = document.getElementById(
  'customizer-migration-text'
) as HTMLSpanElement | null;
const customizerBody = document.getElementById('customizer-body') as HTMLDivElement;
const btnCustomizerReset = document.getElementById('btn-customizer-reset') as HTMLButtonElement;
const btnCustomizerSave = document.getElementById('btn-customizer-save') as HTMLButtonElement;
const historyDrawer = document.getElementById('history-drawer') as HTMLElement | null;
const historyEntrypointTag = document.getElementById('history-entrypoint-tag') as HTMLSpanElement | null;
const btnHistoryStepOlder = document.getElementById('btn-history-step-older') as HTMLButtonElement | null;
const btnHistoryStepNewer = document.getElementById('btn-history-step-newer') as HTMLButtonElement | null;
const btnHistoryClose = document.getElementById('btn-history-close') as HTMLButtonElement | null;
const historyCompareReadout = document.getElementById('history-compare-readout') as HTMLDivElement | null;
const historyReadoutFrom = document.getElementById('history-readout-from') as HTMLSpanElement | null;
const historyReadoutTo = document.getElementById('history-readout-to') as HTMLSpanElement | null;
const historySingleReadout = document.getElementById('history-single-readout') as HTMLDivElement | null;
const historyMigrationBanner = document.getElementById('history-migration-banner') as HTMLDivElement | null;
const historyMigrationText = document.getElementById('history-migration-text') as HTMLSpanElement | null;
const historyCheckoutBanner = document.getElementById('history-checkout-banner') as HTMLDivElement | null;
const historyCheckoutText = document.getElementById('history-checkout-text') as HTMLSpanElement | null;
const hudCheckoutPill = document.getElementById('hud-checkout-pill') as HTMLDivElement | null;
const hudCheckoutText = document.getElementById('hud-checkout-text') as HTMLSpanElement | null;
const historyDiffNotes = document.getElementById('history-diff-notes') as HTMLDivElement | null;
const timelineRangeBadge = document.getElementById('timeline-range-badge') as HTMLSpanElement | null;
const timelineFollowPill = document.getElementById('timeline-follow-pill') as HTMLButtonElement | null;
const btnTimelineCompareToggle = document.getElementById(
  'btn-timeline-compare-toggle'
) as HTMLButtonElement | null;
const timelineLayerChips = document.getElementById('timeline-layer-chips') as HTMLDivElement | null;
const historyFooterHint = document.getElementById('history-footer-hint') as HTMLSpanElement | null;
const btnTimelineRestore = document.getElementById(
  'btn-timeline-restore'
) as HTMLButtonElement | null;
const btnTimelineClear = document.getElementById('btn-timeline-clear') as HTMLButtonElement | null;
const timelineTrackScroll = document.getElementById('timeline-track-scroll') as HTMLDivElement | null;
const timelineEmpty = document.getElementById('timeline-empty') as HTMLDivElement | null;
const timelineTrack = document.getElementById('timeline-track') as HTMLDivElement | null;
const vsliderRailBg = document.getElementById('vslider-rail-bg') as HTMLDivElement | null;
const vsliderNodesEl = document.getElementById('vslider-nodes') as HTMLDivElement | null;
const timelineTicksEl = document.getElementById('timeline-ticks') as HTMLDivElement | null;
const timelineRangeBar = document.getElementById('timeline-range-bar') as HTMLDivElement | null;
const timelineThumbFrom = document.getElementById('timeline-thumb-from') as HTMLButtonElement | null;
const timelineThumbTo = document.getElementById('timeline-thumb-to') as HTMLButtonElement | null;
const consoleDrawer = document.getElementById('console-drawer') as HTMLElement;
const consoleBody = document.getElementById('console-body') as HTMLDivElement;
const btnConsoleClear = document.getElementById('btn-console-clear') as HTMLButtonElement;
const btnConsoleClose = document.getElementById('btn-console-close') as HTMLButtonElement;
const hudInfo = document.getElementById('hud-info') as HTMLDivElement | null;
const hudFile = document.getElementById('hud-file') as HTMLSpanElement;
const hudStats = document.getElementById('hud-stats') as HTMLSpanElement;
const hudChangeDesc = document.getElementById('hud-change-desc') as HTMLSpanElement | null;
const hudMeasure = document.getElementById('hud-measure') as HTMLDivElement;
const measureText = document.getElementById('measure-text') as HTMLSpanElement;
const spinner = document.getElementById('spinner') as HTMLDivElement;
const spinnerText = document.getElementById('spinner-text') as HTMLSpanElement;
const btnCancelRender = document.getElementById('btn-cancel-render') as HTMLButtonElement | null;
const emptyState = document.getElementById('empty-state') as HTMLDivElement;
const emptyTitle = document.getElementById('empty-title') as HTMLHeadingElement;
const emptyMessage = document.getElementById('empty-message') as HTMLParagraphElement;

let currentMode: '3d' | '2d' = '3d';
let vcCurrentTier: ViewCubeTier = 'standard';
let vcCurrentHoverRegion: ViewCubeRegionId | null = null;
let vcLastTriadOrderKey = '';
let vcToastTimer: ReturnType<typeof setTimeout> | null = null;
const vcRegionCells = new Map<ViewCubeRegionId, HTMLButtonElement[]>();
const vcFaceEls = new Map<
  ViewCubeFaceId,
  {
    el: HTMLDivElement;
    centerBtn: HTMLButtonElement;
    fullText: string;
    shortText: string;
    normal: [number, number, number];
  }
>();
interface VcTriadNodeGroup {
  group: SVGGElement;
  line: SVGLineElement;
  text: SVGTextElement;
}
const vcTriadPool = new Map<'x' | 'y' | 'z', VcTriadNodeGroup>();
let vcTriadOriginDot: SVGCircleElement | null = null;
let currentSourceCode = '';
let currentDisplayName = 'model.scad';
let currentFileUri: string | null = null;
let currentProjectId: string | null = null;
let currentModelKey: string | null = null;
let currentBounds: BoundingBox | null = null;
let currentTriangleCount = 0;
let lastModelIdentity = '';
let activeDiffStats: ThreeWayDiffStats | DiffStats | null = null;
let activeDiffRef = 'HEAD';
let activeDiffFromLabel = 'HEAD';
let activeDiffToLabel = 'Working';
let activeDiffFromDescription: string | null = null;
let activeDiffToDescription: string | null = null;
let activeSingleDescription: string | null = null;
let activeDiffRangeLabel: string | null = null;
let activeDiffMode: DiffDisplayMode = 'overlay';
let activeDiffComputationMode: DiffComputationMode = 'overlay';
let activeDiffSurfaceCounts: {
  unchangedTriangles: number;
  addedTriangles: number;
  removedTriangles: number;
} | null = null;
let activeDiffViewStyle: DiffViewStyle = 'split';
let splitWipeRatio = 0.5;
let splitWipeRightMode: SplitWipeRightMode = 'csg';
let splitCurtainDragging = false;
let diffLayerVisibility: DiffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
let isStandaloneMode = false;
let isGlobalHostView = false;
let currentMeasurement: MeasurementState = { p1: null, p2: null, distance: null };
let renderGeneration = 0;
let activeRequestKey: string | null = null;
let canWriteFile = false;
let canUpdateModelContext = false;
let canSendMessage = false;
let canSendNewThread = false;
let showGrid = true;
let showAxes = true;
let showWireframe = false;
let xrayMode = false;
let measureMode = false;
let measureUnit: MeasureUnit = (() => {
  try {
    const saved = window.localStorage?.getItem('openscad.measureUnit');
    return saved === 'in' ? 'in' : 'mm';
  } catch {
    return 'mm';
  }
})();
let circleSpacingMode: CircleSpacingMode = 'center';
let keptMeasurements: KeptMeasurement[] = [];
let savedListExpanded = false;
const measureOverlay = document.getElementById('measure-overlay') as HTMLDivElement | null;
const measureKeptOverlay = document.getElementById('measure-kept-overlay') as HTMLDivElement | null;
const measureReticleSvg = document.getElementById('measure-reticle-svg') as SVGSVGElement | null;
const measureHoverPill = document.getElementById('measure-hover-pill') as HTMLDivElement | null;
const measureLoupeCanvas = document.getElementById('measure-loupe-canvas') as HTMLCanvasElement | null;
const btnMeasMode2pt = document.getElementById('btn-meas-mode-2pt') as HTMLButtonElement | null;
const btnMeasModeWall = document.getElementById('btn-meas-mode-wall') as HTMLButtonElement | null;
const btnMeasModeAngle = document.getElementById('btn-meas-mode-angle') as HTMLButtonElement | null;
const btnMeasSnap = document.getElementById('btn-meas-snap') as HTMLButtonElement | null;
const btnMeasLoupe = document.getElementById('btn-meas-loupe') as HTMLButtonElement | null;
const btnMeasUnit = document.getElementById('btn-meas-unit') as HTMLButtonElement | null;
const btnMeasCopy = document.getElementById('btn-meas-copy') as HTMLButtonElement | null;
const btnMeasKeep = document.getElementById('btn-meas-keep') as HTMLButtonElement | null;
const btnMeasOptions = document.getElementById('btn-meas-options') as HTMLButtonElement | null;
const measOptionsPanel = document.getElementById('meas-options-panel') as HTMLDivElement | null;
const measOptLw = document.getElementById('meas-opt-lw') as HTMLInputElement | null;
const measOptLwVal = document.getElementById('meas-opt-lw-val') as HTMLSpanElement | null;
const measOptZoom = document.getElementById('meas-opt-zoom') as HTMLInputElement | null;
const measOptZoomVal = document.getElementById('meas-opt-zoom-val') as HTMLSpanElement | null;
const measOptProx = document.getElementById('meas-opt-prox') as HTMLInputElement | null;
const measOptProxVal = document.getElementById('meas-opt-prox-val') as HTMLSpanElement | null;
const measOptDots = document.getElementById('meas-opt-dots') as HTMLInputElement | null;
const measOptDotsVal = document.getElementById('meas-opt-dots-val') as HTMLSpanElement | null;
const btnMeasFaceReveal = document.getElementById('btn-meas-face-reveal') as HTMLButtonElement | null;
const btnMeasTether = document.getElementById('btn-meas-tether') as HTMLButtonElement | null;
const btnMeasAnglePlane = document.getElementById('btn-meas-angle-plane') as HTMLButtonElement | null;
const measAxisRow = document.getElementById('meas-axis-row') as HTMLDivElement | null;
const measAxisBar = document.getElementById('meas-axis-bar') as HTMLDivElement | null;
const btnMeasDelta = document.getElementById('btn-meas-delta') as HTMLButtonElement | null;
const measureDetails = document.getElementById('measure-details') as HTMLDivElement | null;
const measCircleSpacing = document.getElementById('meas-circle-spacing') as HTMLDivElement | null;
const measSavedWrap = document.getElementById('meas-saved-wrap') as HTMLDivElement | null;
const measSavedToggle = document.getElementById('meas-saved-toggle') as HTMLButtonElement | null;
const btnMeasSavedClear = document.getElementById('btn-meas-saved-clear') as HTMLButtonElement | null;
const measSavedList = document.getElementById('meas-saved-list') as HTMLDivElement | null;
let measureOptionsOpen = false;
let measureVisualSettings: MeasureVisualSettings = {
  ...DEFAULT_MEASURE_VISUAL_SETTINGS,
  filters: { ...DEFAULT_MEASURE_VISUAL_SETTINGS.filters },
};
let pinMode = false;
let spatialPins: SpatialPin[] = [];
let selectedPinUid: string | null = null;
let pinUidCounter = 0;
let pinRaycastOcclusion = new Map<string, boolean>();
let isPinRaycastFresh = false;
let pinRaycastTimer: ReturnType<typeof setTimeout> | undefined;
let pinLimitNotice: string | null = null;
let pinLimitTimer: ReturnType<typeof setTimeout> | undefined;
let pinsSaveTimer: ReturnType<typeof setTimeout> | undefined;
let customizerOverrides: Record<string, ParameterValue> = {};
let liveCustomizerOverrides: Record<string, ParameterValue> = {};
let customizerOpenedByUser = false;
let customizerAutoOpenedForHistory = false;
let customizerUserDismissedWhileHistorical = false;
let customizerSchemaKey = '';
let customizerDebounce: ReturnType<typeof setTimeout> | undefined;

// Right-side Design History drawer, vertical non-overlapping slider & progressive drag state
let historyDrawerOpen = false;
let historyDrawerUserToggled = false;
let historyLoadedViaFileOpen = false;
let timelineIterations: IterationSummary[] = [];
let timelineSelection: TimelineSelection | null = null;
let timelineHasGitHead = false;
let timelineIsInline = false;
let pendingNewIterationId: string | null = null;
let activeIterationId: string | null = null;
let latestRecordedDepsSha256: string | null = null;
let restoreDriftPendingIterId: string | null = null;
let isCheckingOutIteration = false;
let checkoutTargetLabel: string | null = null;
let timelineDraggingThumb: 'from' | 'to' | null = null;
let timelineDragSelection: TimelineSelection | null = null;
const standaloneTimelineMap = new Map<string, StandaloneTimelineEntry>();
const viewerMeshCache = new Map<string, { mode: '3d' | '2d'; dataText: string }>();
const viewerIterationPayloadCache = new Map<string, RenderPayload>();
const viewerDiffPayloadCache = new Map<string, RenderPayload>();
const VIEWER_MESH_CACHE_LIMIT = 24;

const renderer3d = new Renderer3D(canvas3d, handleMeasurementUpdate);
const viewer2d = new Viewer2D(viewer2dEl);

renderer3d.setOnSurfacePick(handleSurfacePick);
renderer3d.setOnCameraChange(handleCameraChanged);
renderer3d.setOnMeasureHover(handleMeasureHover);
renderer3d.setMeasureOverlayCallback(renderMeasureOverlayFrame);
renderer3d.setMeasureVisualSettings(measureVisualSettings);
viewer2d.setOnMeasureChange(handleMeasurementUpdate);
viewer2d.setOnMeasureHover(handleMeasureHover);

function updatePinCardSendButton(): void {
  const hideDispatch = isStandaloneMode || isGlobalHostView;
  const canInstantSend = !hideDispatch && (canSendMessage || canUpdateModelContext);
  btnPinSend.classList.toggle('hidden', !canInstantSend);
  if (!canInstantSend) return;
  const count = spatialPins.length;
  if (canSendMessage) {
    btnPinSend.textContent = count > 1 ? `Send All (${count}) ↵` : 'Send to Agent ↵';
  } else {
    btnPinSend.textContent = count > 1 ? `Attach (${count}) ↵` : 'Attach ↵';
  }
}

function updateAgentDispatchVisibility(): void {
  const hideDispatch = isStandaloneMode || isGlobalHostView;
  btnAttach.classList.toggle('hidden', hideDispatch || !canUpdateModelContext);
  btnSendAgent.classList.toggle('hidden', hideDispatch || !canSendMessage);
  btnSendNewThread.classList.toggle('hidden', hideDispatch || !canSendNewThread);
  updatePinCardSendButton();
}

function setPinModeEnabled(enabled: boolean): void {
  const effective = enabled && currentMode === '3d';
  if (effective && measureMode) {
    measureMode = false;
    btnMeasure.classList.remove('active');
    renderer3d.setMeasureMode(false, false);
  }
  pinMode = effective;
  btnPin.classList.toggle('active', pinMode);
  renderer3d.setPinMode(pinMode);
  updatePinHud();
}

function updateDisplayPopoverUi(): void {
  const is2d = currentMode === '2d';
  btnDisplay.disabled = is2d;
  if (is2d) {
    displayPopover.classList.add('hidden');
    btnDisplay.setAttribute('aria-expanded', 'false');
  }
  const menuOpen = !displayPopover.classList.contains('hidden');
  displayXRayDot.classList.toggle('hidden', !xrayMode || is2d);
  btnDisplay.classList.toggle('active', !is2d && (xrayMode || menuOpen));

  btnGrid.classList.toggle('active', showGrid);
  btnGrid.setAttribute('aria-checked', String(showGrid));
  btnAxes.classList.toggle('active', showAxes);
  btnAxes.setAttribute('aria-checked', String(showAxes));
  btnWireframe.classList.toggle('active', showWireframe);
  btnWireframe.setAttribute('aria-checked', String(showWireframe));
  btnXRay.classList.toggle('active', xrayMode);
  btnXRay.setAttribute('aria-checked', String(xrayMode));
  syncViewCubeModeUi();
}

function updatePinBadgeAndButton(): void {
  const count = spatialPins.length;
  pinCountBadge.textContent = String(count);
  pinCountBadge.classList.toggle('hidden', count === 0);
  const is2d = currentMode === '2d';
  btnPin.disabled = is2d;
  btnPin.title = is2d
    ? '3D surface pins are unavailable in 2D SVG mode'
    : 'Click 3D surface to drop numbered annotation pins (#1–#8)';
  updateDisplayPopoverUi();
}

function updatePinHud(): void {
  updatePinBadgeAndButton();
  updatePinCardSendButton();
  if (currentMode !== '3d') {
    hudPins.classList.add('hidden');
    viewportContainer.classList.remove('pins-visible');
    return;
  }

  const count = spatialPins.length;
  const hasPriorTurn = count > 0 && spatialPins.every((p) => p.priorTurn);
  const anyPriorTurn = spatialPins.some((p) => p.priorTurn);

  if (pinLimitNotice) {
    pinsStatusText.textContent = pinLimitNotice;
    hudPins.classList.toggle('hud-pins-prior', anyPriorTurn);
    btnPinsClear.classList.toggle('hidden', count === 0);
    hudPins.classList.remove('hidden');
    viewportContainer.classList.add('pins-visible');
    return;
  }

  if (count === 0) {
    if (pinMode) {
      pinsStatusText.textContent = `Pin mode — click 3D surface (0/${MAX_SPATIAL_PINS})`;
      hudPins.classList.remove('hud-pins-prior');
      btnPinsClear.classList.add('hidden');
      hudPins.classList.remove('hidden');
      viewportContainer.classList.add('pins-visible');
    } else {
      hudPins.classList.add('hidden');
      viewportContainer.classList.remove('pins-visible');
    }
    return;
  }

  btnPinsClear.classList.remove('hidden');
  hudPins.classList.toggle('hud-pins-prior', anyPriorTurn);
  if (hasPriorTurn) {
    pinsStatusText.textContent = `Prior turn (${count} pin${count === 1 ? '' : 's'})`;
  } else if (anyPriorTurn) {
    pinsStatusText.textContent = `${count}/${MAX_SPATIAL_PINS} pins (includes prior turn)`;
  } else {
    pinsStatusText.textContent =
      count === 1
        ? `1/${MAX_SPATIAL_PINS} pin (#1)`
        : `${count}/${MAX_SPATIAL_PINS} pins (#1–#${count})`;
  }
  hudPins.classList.remove('hidden');
  viewportContainer.classList.add('pins-visible');
}

function createPinSvgNode(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function appendDottedLeaderLine(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  accent: string,
  opacity: number,
  drawTerminalDot: boolean
): void {
  pinLeaderSvg.appendChild(
    createPinSvgNode('line', {
      x1: x1.toFixed(1),
      y1: y1.toFixed(1),
      x2: x2.toFixed(1),
      y2: y2.toFixed(1),
      stroke: '#ffffff',
      'stroke-opacity': (opacity * 0.6).toFixed(2),
      'stroke-width': '3.4',
      'stroke-dasharray': '1.5 5',
      'stroke-linecap': 'round',
    })
  );
  pinLeaderSvg.appendChild(
    createPinSvgNode('line', {
      x1: x1.toFixed(1),
      y1: y1.toFixed(1),
      x2: x2.toFixed(1),
      y2: y2.toFixed(1),
      stroke: accent,
      'stroke-opacity': opacity.toFixed(2),
      'stroke-width': '1.8',
      'stroke-dasharray': '1.5 5',
      'stroke-linecap': 'round',
    })
  );
  if (drawTerminalDot) {
    pinLeaderSvg.appendChild(
      createPinSvgNode('circle', {
        cx: x2.toFixed(1),
        cy: y2.toFixed(1),
        r: '3',
        fill: accent,
        stroke: '#ffffff',
        'stroke-width': '1.2',
        opacity: opacity.toFixed(2),
      })
    );
  }
}

function closePinPopover(): void {
  const hadSelected = selectedPinUid !== null;
  selectedPinUid = null;
  pinPopover.classList.add('hidden');
  pinOverlay.querySelectorAll('.pin-target-selected').forEach((el) => {
    el.classList.remove('pin-target-selected');
  });
  if (hadSelected && spatialPins.length > 0 && currentMode === '3d') {
    updatePinOverlayPositions(false);
  }
}

function positionPinPopover(): { left: number; top: number; width: number; height: number } | null {
  if (!selectedPinUid || pinPopover.classList.contains('hidden')) {
    return null;
  }
  const pin = spatialPins.find((p) => p.uid === selectedPinUid);
  if (!pin || currentMode !== '3d') {
    closePinPopover();
    return null;
  }
  const { width, height } = renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return null;

  const proj = projectWorldToScreen(pin.point, renderer3d.getViewProjectionMatrix(), width, height);
  if (!proj.inView) {
    closePinPopover();
    return null;
  }

  const popW = pinPopover.offsetWidth || 274;
  const popH = pinPopover.offsetHeight || 175;
  const margin = 12;
  const leaderGap = 36;
  let left = proj.x + leaderGap;
  let top = proj.y - 24;
  if (left + popW > width - margin) {
    left = proj.x - popW - leaderGap;
  }
  left = Math.max(margin, Math.min(width - popW - margin, left));
  top = Math.max(margin, Math.min(height - popH - margin, top));

  const roundedLeft = Math.round(left);
  const roundedTop = Math.round(top);
  pinPopover.style.left = `${roundedLeft}px`;
  pinPopover.style.top = `${roundedTop}px`;
  return { left: roundedLeft, top: roundedTop, width: popW, height: popH };
}

function getActiveIterationSummary(): IterationSummary | null {
  if (!activeIterationId) return null;
  return timelineIterations.find((it) => it.id === activeIterationId) ?? null;
}

function getLatestTimelineIteration(): IterationSummary | null {
  return timelineIterations.length > 0 ? timelineIterations[timelineIterations.length - 1] : null;
}

function isViewingHistoricalIteration(): boolean {
  if (timelineIterations.length === 0 || !timelineSelection) {
    return false;
  }
  const latest = getLatestTimelineIteration();
  if (!latest) return false;
  return timelineSelection.fromId !== timelineSelection.toId || timelineSelection.toId !== latest.id;
}

function isPinVisibleInCurrentView(pin: SpatialPin): boolean {
  if (timelineIterations.length === 0 || !timelineSelection) {
    return true;
  }
  if (activeDiffRangeLabel) {
    if (pin.diffRangeLabel === activeDiffRangeLabel) {
      return true;
    }
    return (
      !pin.iterationId ||
      pin.iterationId === timelineSelection.toId ||
      pin.iterationId === timelineSelection.fromId
    );
  }
  if (!pin.iterationId) {
    return true;
  }
  return pin.iterationId === timelineSelection.toId;
}

function getVisibleViewPins(): SpatialPin[] {
  return spatialPins.filter((p) => isPinVisibleInCurrentView(p));
}

function schedulePersistPins(): void {
  if (isStandaloneMode || !currentModelKey) return;
  if (pinsSaveTimer) {
    clearTimeout(pinsSaveTimer);
  }
  const modelKeyToSave = currentModelKey;
  const projectIdToSave = currentProjectId;
  const snapshot = spatialPins.map((p) => ({ ...p }));
  pinsSaveTimer = setTimeout(() => {
    pinsSaveTimer = undefined;
    void rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'save_pins',
        modelKey: modelKeyToSave,
        projectId: projectIdToSave ?? undefined,
        pins: snapshot,
      },
    }).catch(() => {
      // Non-fatal if host/server cannot persist pins right now
    });
  }, 220);
}

function findPinOverlayElement(
  cls: 'pin-target' | 'pin-tag',
  uid: string
): HTMLButtonElement | null {
  const candidates = pinOverlay.querySelectorAll<HTMLButtonElement>(`.${cls}`);
  for (const el of candidates) {
    if (el.dataset.pinUid === uid) return el;
  }
  return null;
}

function openPinPopover(uid: string): void {
  const pin = spatialPins.find((p) => p.uid === uid);
  if (!pin || currentMode !== '3d') return;
  selectedPinUid = uid;

  pinPopoverBadge.textContent = String(pin.number);
  pinPopoverBadge.classList.toggle('pin-popover-badge-prior', pin.priorTurn);
  const provTag = formatPinProvenanceTag(pin);
  const faceParts = [pin.faceLabel];
  if (provTag) faceParts.push(provTag);
  if (pin.priorTurn) faceParts.push('Prior turn');
  pinPopoverFace.textContent = faceParts.join(' · ');

  // Collapse raw coordinates by default so the floating card stays clean
  pinPopoverTelemetry.classList.add('hidden');
  btnPinCoordsToggle.classList.remove('active');

  const [x, y, z] = pin.point;
  const [nx, ny, nz] = pin.normal;
  pinPopoverCoords.textContent =
    `pos [${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}] mm · n [${nx.toFixed(2)}, ${ny.toFixed(2)}, ${nz.toFixed(2)}]`;
  if (pin.boundsOffsets) {
    const o = pin.boundsOffsets;
    pinPopoverBounds.textContent =
      `bounds: X +${o.fromMinX.toFixed(1)}/-${o.fromMaxX.toFixed(1)} · ` +
      `Y +${o.fromMinY.toFixed(1)}/-${o.fromMaxY.toFixed(1)} · ` +
      `Z +${o.fromMinZ.toFixed(1)}/-${o.fromMaxZ.toFixed(1)} mm`;
    pinPopoverBounds.classList.remove('hidden');
  } else {
    pinPopoverBounds.textContent = '';
    pinPopoverBounds.classList.add('hidden');
  }

  pinNoteInput.value = pin.note;
  updatePinCardSendButton();
  pinPopover.classList.remove('hidden');
  pinOverlay.querySelectorAll<HTMLButtonElement>('.pin-target').forEach((el) => {
    el.classList.toggle('pin-target-selected', el.dataset.pinUid === uid);
  });
  updatePinOverlayPositions(false);
  pinNoteInput.focus();
  pinNoteInput.setSelectionRange(pinNoteInput.value.length, pinNoteInput.value.length);
}

function runPinIdleRaycastOcclusion(): void {
  const visiblePins = getVisibleViewPins();
  if (currentMode !== '3d' || visiblePins.length === 0) return;
  const xrayOn = renderer3d.isXRayActive();
  for (const pin of visiblePins) {
    const occluded = xrayOn ? false : renderer3d.isPointOccluded(pin.point, pin.normal, true);
    pinRaycastOcclusion.set(pin.uid, occluded);
  }
  isPinRaycastFresh = true;
  updatePinOverlayPositions(false);
}

function schedulePinOcclusionRaycast(): void {
  isPinRaycastFresh = false;
  if (pinRaycastTimer) {
    clearTimeout(pinRaycastTimer);
  }
  pinRaycastTimer = setTimeout(() => {
    pinRaycastTimer = undefined;
    runPinIdleRaycastOcclusion();
  }, 120);
}

function updatePinOverlayPositions(runImmediateRaycast = false): void {
  const visiblePins = getVisibleViewPins();
  if (currentMode !== '3d' || visiblePins.length === 0) {
    pinLeaderSvg.innerHTML = '';
    pinLeaderSvg.classList.add('hidden');
    pinOverlay.classList.add('hidden');
    if (selectedPinUid) closePinPopover();
    return;
  }

  pinLeaderSvg.classList.remove('hidden');
  pinOverlay.classList.remove('hidden');
  const { width, height } = renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return;

  pinLeaderSvg.innerHTML = '';
  const viewProj = renderer3d.getViewProjectionMatrix();
  const cardOpen = Boolean(selectedPinUid && !pinPopover.classList.contains('hidden'));
  const cardRect = cardOpen ? positionPinPopover() : null;
  const xrayOn = renderer3d.isXRayActive();

  for (const pin of visiblePins) {
    const targetEl = findPinOverlayElement('pin-target', pin.uid);
    const tagEl = findPinOverlayElement('pin-tag', pin.uid);
    if (!targetEl || !tagEl) continue;

    const proj = projectWorldToScreen(pin.point, viewProj, width, height);
    if (!proj.inView) {
      targetEl.classList.add('hidden');
      tagEl.classList.add('hidden');
      continue;
    }

    targetEl.classList.remove('hidden');
    targetEl.style.left = `${proj.x.toFixed(1)}px`;
    targetEl.style.top = `${proj.y.toFixed(1)}px`;

    let occluded: boolean;
    if (xrayOn) {
      occluded = false;
      pinRaycastOcclusion.set(pin.uid, false);
    } else if (runImmediateRaycast) {
      occluded = renderer3d.isPointOccluded(pin.point, pin.normal, true);
      pinRaycastOcclusion.set(pin.uid, occluded);
    } else if (isPinRaycastFresh && pinRaycastOcclusion.has(pin.uid)) {
      occluded = Boolean(pinRaycastOcclusion.get(pin.uid));
    } else {
      occluded = renderer3d.isPointOccluded(pin.point, pin.normal, false);
    }

    targetEl.classList.toggle('pin-target-occluded', occluded);
    tagEl.classList.toggle('pin-tag-occluded', occluded);

    const accent = pin.priorTurn ? '#64748b' : '#f97316';
    const isActiveWithCard = Boolean(cardRect && pin.uid === selectedPinUid);

    if (isActiveWithCard && cardRect) {
      // Hide idle offset tag while the floating card is connected via dotted leader
      tagEl.classList.add('hidden');
      const leader = computeCalloutLeaderGeometry(proj.x, proj.y, 7.5, cardRect);
      if (leader.visible) {
        appendDottedLeaderLine(
          leader.startX,
          leader.startY,
          leader.endX,
          leader.endY,
          accent,
          occluded ? 0.35 : 0.95,
          true
        );
      }
    } else {
      // Idle/placed pin: show compact #N tag offset slightly from the surface ring with a dotted stem
      const tagPos = computeIdlePinTagOffset(pin.number - 1, proj.x, proj.y, width, height, 26, 14);
      tagEl.classList.remove('hidden');
      tagEl.style.left = `${tagPos.x.toFixed(1)}px`;
      tagEl.style.top = `${tagPos.y.toFixed(1)}px`;

      const dx = tagPos.x - proj.x;
      const dy = tagPos.y - proj.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 14) {
        const sx = proj.x + (dx / dist) * 7.5;
        const sy = proj.y + (dy / dist) * 7.5;
        const ex = tagPos.x - (dx / dist) * 10;
        const ey = tagPos.y - (dy / dist) * 10;
        appendDottedLeaderLine(sx, sy, ex, ey, accent, occluded ? 0.28 : 0.85, false);
      }
    }
  }

  if (runImmediateRaycast) {
    isPinRaycastFresh = true;
  }
}

function handleCameraChanged(): void {
  if (currentMode !== '3d') return;
  syncViewCubeTransform();
  renderKeptMeasurementPills();
  if (spatialPins.length === 0) return;
  updatePinOverlayPositions(false);
  schedulePinOcclusionRaycast();
}

function formatPinTooltip(pin: SpatialPin): string {
  const provTag = formatPinProvenanceTag(pin);
  const label = provTag ? `#${pin.number} ${provTag}` : `#${pin.number}`;
  return pin.note.trim()
    ? `Pin ${label} (${pin.faceLabel}): ${pin.note.trim()}`
    : `Pin ${label} (${pin.faceLabel}) — click to add note`;
}

function rebuildPinMarkers(): void {
  pinOverlay.innerHTML = '';
  const visiblePins = getVisibleViewPins();
  if (selectedPinUid && !visiblePins.some((p) => p.uid === selectedPinUid)) {
    selectedPinUid = null;
    pinPopover.classList.add('hidden');
  }
  for (const pin of visiblePins) {
    const tooltip = formatPinTooltip(pin);

    // 1. Hollow unobstructed target ring directly on the clicked 3D surface point
    const targetBtn = document.createElement('button');
    targetBtn.type = 'button';
    targetBtn.className = 'pin-target';
    targetBtn.dataset.pinUid = pin.uid;
    targetBtn.title = tooltip;
    targetBtn.classList.toggle('pin-target-prior', pin.priorTurn);
    targetBtn.classList.toggle('pin-target-selected', pin.uid === selectedPinUid);

    const ring = document.createElement('span');
    ring.className = 'pin-target-ring';
    const dot = document.createElement('span');
    dot.className = 'pin-target-dot';
    ring.appendChild(dot);
    targetBtn.appendChild(ring);

    targetBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    targetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPinPopover(pin.uid);
    });
    pinOverlay.appendChild(targetBtn);

    // 2. Offset numbered #N pill tag for idle pins (connected via short dotted stem)
    const tagBtn = document.createElement('button');
    tagBtn.type = 'button';
    tagBtn.className = 'pin-tag';
    tagBtn.dataset.pinUid = pin.uid;
    tagBtn.textContent = String(pin.number);
    tagBtn.title = tooltip;
    tagBtn.classList.toggle('pin-tag-prior', pin.priorTurn);
    tagBtn.classList.toggle('pin-tag-has-note', Boolean(pin.note.trim()));
    tagBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    tagBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPinPopover(pin.uid);
    });
    pinOverlay.appendChild(tagBtn);
  }
  updatePinOverlayPositions(true);
  updatePinHud();
  refreshTimelinePinDots();
}

function renumberPins(): void {
  spatialPins.forEach((pin, idx) => {
    pin.number = idx + 1;
  });
}

function deletePin(uid: string): void {
  spatialPins = spatialPins.filter((p) => p.uid !== uid);
  pinRaycastOcclusion.delete(uid);
  if (selectedPinUid === uid) {
    selectedPinUid = null;
    pinPopover.classList.add('hidden');
  }
  renumberPins();
  rebuildPinMarkers();
  schedulePersistPins();
}

function clearAllPins(persist = true): void {
  spatialPins = [];
  pinRaycastOcclusion.clear();
  isPinRaycastFresh = false;
  if (pinRaycastTimer) {
    clearTimeout(pinRaycastTimer);
    pinRaycastTimer = undefined;
  }
  pinLimitNotice = null;
  if (pinLimitTimer) {
    clearTimeout(pinLimitTimer);
    pinLimitTimer = undefined;
  }
  selectedPinUid = null;
  pinPopover.classList.add('hidden');
  pinLeaderSvg.innerHTML = '';
  pinLeaderSvg.classList.add('hidden');
  pinOverlay.innerHTML = '';
  pinOverlay.classList.add('hidden');
  updatePinHud();
  refreshTimelinePinDots();
  if (persist) {
    schedulePersistPins();
  }
}

function transitionPinsToPriorTurn(): void {
  if (spatialPins.length === 0) return;
  for (const pin of spatialPins) {
    pin.priorTurn = true;
  }
  selectedPinUid = null;
  pinPopover.classList.add('hidden');
  rebuildPinMarkers();
  schedulePersistPins();
}

function hydratePersistedPins(pins: SpatialPin[] | undefined): void {
  if (!Array.isArray(pins) || pins.length === 0) {
    return;
  }
  spatialPins = pins.slice(0, MAX_SPATIAL_PINS).map((p, idx) => {
    const uid = typeof p.uid === 'string' && p.uid.trim() ? p.uid : `pin_${++pinUidCounter}`;
    const numMatch = uid.match(/^pin_(\d+)$/);
    if (numMatch) {
      pinUidCounter = Math.max(pinUidCounter, Number(numMatch[1]));
    }
    return {
      ...p,
      uid,
      number: idx + 1,
    };
  });
  rebuildPinMarkers();
}

function handleSurfacePick(hit: SurfacePickResult): void {
  if (currentMode !== '3d') return;
  if (spatialPins.length >= MAX_SPATIAL_PINS) {
    pinLimitNotice = `Max ${MAX_SPATIAL_PINS} pins reached — delete or clear to add more`;
    if (pinLimitTimer) clearTimeout(pinLimitTimer);
    pinLimitTimer = setTimeout(() => {
      pinLimitNotice = null;
      pinLimitTimer = undefined;
      updatePinHud();
    }, 2600);
    updatePinHud();
    return;
  }

  const uid = `pin_${++pinUidCounter}`;
  const isDiff = renderer3d.isDiffMode();
  const activeIter = getActiveIterationSummary();
  const targetIter =
    isDiff && timelineSelection
      ? timelineIterations.find((it) => it.id === timelineSelection?.toId) ?? activeIter
      : activeIter;

  const pin: SpatialPin = {
    uid,
    number: spatialPins.length + 1,
    point: [hit.point[0], hit.point[1], hit.point[2]],
    normal: [hit.normal[0], hit.normal[1], hit.normal[2]],
    faceLabel: classifyCardinalFace(hit.normal),
    boundsOffsets: currentBounds ? computeBoundsOffsets(hit.point, currentBounds) : null,
    note: '',
    priorTurn: false,
    ...(targetIter
      ? {
          iterationId: targetIter.id,
          iterationIndex: targetIter.index,
          iterationLabel: targetIter.label,
        }
      : {}),
    ...(isDiff && activeDiffRangeLabel ? { diffRangeLabel: activeDiffRangeLabel } : {}),
    ...(isDiff && hit.diffRole ? { diffRole: hit.diffRole } : {}),
  };
  spatialPins.push(pin);
  pinRaycastOcclusion.set(uid, false);
  rebuildPinMarkers();
  schedulePersistPins();
  openPinPopover(uid);
}

function collectVisiblePinCallouts(): VisiblePinCallout[] {
  const visiblePins = getVisibleViewPins();
  if (currentMode !== '3d' || visiblePins.length === 0) {
    return [];
  }
  const viewProj = renderer3d.getViewProjectionMatrix();
  const xrayOn = renderer3d.isXRayActive();
  const callouts: VisiblePinCallout[] = [];
  for (const pin of visiblePins) {
    const proj = projectWorldToScreen(pin.point, viewProj, 1, 1);
    if (!proj.inView) continue;
    const occluded = xrayOn ? false : renderer3d.isPointOccluded(pin.point, pin.normal, true);
    pinRaycastOcclusion.set(pin.uid, occluded);
    if (occluded) continue;
    callouts.push({
      number: pin.number,
      normX: proj.x,
      normY: proj.y,
      priorTurn: pin.priorTurn,
    });
  }
  isPinRaycastFresh = true;
  return callouts;
}

function applyHostContext(hostCtx: Record<string, unknown>): void {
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
    canWriteFile = agyRes.write;
    btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);
    renderTimelineBar(false);
  }

  const agyUi = hostCtx['com.google.antigravity/ui'] as { entrypoint?: string } | undefined;
  if (
    hostCtx.entrypoint !== undefined ||
    agyUi?.entrypoint !== undefined ||
    hostCtx.displayMode !== undefined
  ) {
    isGlobalHostView =
      hostCtx.entrypoint === 'global' ||
      agyUi?.entrypoint === 'global' ||
      hostCtx.displayMode === 'global';
    updateAgentDispatchVisibility();
  }

  renderer3d.refreshThemeColors();
  viewer2d.refreshThemeColors(isLightTheme);
  syncViewCubeTransform();
}

function formatSnapBadge(kind: string | null | undefined): string {
  if (kind === 'vertex') return 'Vtx';
  if (kind === 'midpoint') return 'Mid';
  if (kind === 'center') return 'Cen';
  if (kind === 'rim') return 'Rim';
  if (kind === 'face_center') return 'Fac';
  if (kind === 'surface') return 'Surf';
  return '';
}

function getSnapMarkerColor(kind: string, isLight: boolean): string {
  if (kind === 'vertex') return isLight ? '#0284c7' : '#38bdf8';
  if (kind === 'midpoint') return isLight ? '#d97706' : '#fbbf24';
  if (kind === 'center') return isLight ? '#db2777' : '#ec4899';
  if (kind === 'rim') return isLight ? '#db2777' : '#f472b6';
  if (kind === 'face_center') return isLight ? '#059669' : '#10b981';
  return isLight ? '#475569' : '#cbd5e1';
}

function syncMeasureOptionsUi(): void {
  const is2d = currentMode === '2d';
  const s = measureVisualSettings;
  if (btnMeasLoupe) {
    btnMeasLoupe.classList.toggle('hidden', is2d);
    btnMeasLoupe.classList.toggle('active', s.loupeEnabled);
    btnMeasLoupe.setAttribute('aria-pressed', String(s.loupeEnabled));
    btnMeasLoupe.textContent = s.loupeEnabled ? `Loupe ${s.loupeZoom.toFixed(1)}×` : 'Loupe';
  }
  if (btnMeasOptions) {
    btnMeasOptions.classList.toggle('hidden', is2d);
    btnMeasOptions.classList.toggle('active', measureOptionsOpen);
    btnMeasOptions.setAttribute('aria-expanded', String(measureOptionsOpen));
  }
  if (measOptionsPanel) {
    measOptionsPanel.classList.toggle('hidden', is2d || !measureOptionsOpen);
    measOptionsPanel.querySelectorAll<HTMLButtonElement>('[data-snap-filter]').forEach((btn) => {
      const key = btn.dataset.snapFilter as keyof MeasureSnapFilters | undefined;
      if (!key) return;
      const active = Boolean(s.filters[key]);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    measOptionsPanel.querySelectorAll<HTMLButtonElement>('[data-lw-preset]').forEach((btn) => {
      const val = Number(btn.dataset.lwPreset);
      btn.classList.toggle('active', Math.abs(s.lineWidth - val) < 0.05);
    });
  }
  if (measOptLw) measOptLw.value = String(s.lineWidth);
  if (measOptLwVal) measOptLwVal.textContent = `${s.lineWidth.toFixed(1)}px`;
  if (measOptZoom) measOptZoom.value = String(s.loupeZoom);
  if (measOptZoomVal) measOptZoomVal.textContent = `${s.loupeZoom.toFixed(1)}×`;
  if (measOptProx) measOptProx.value = String(Math.round(s.proximityRadiusPx));
  if (measOptProxVal) measOptProxVal.textContent = `${Math.round(s.proximityRadiusPx)}px`;
  if (measOptDots) measOptDots.value = String(Math.round(s.baselineDotOpacity * 100));
  if (measOptDotsVal) measOptDotsVal.textContent = `${Math.round(s.baselineDotOpacity * 100)}%`;
  if (btnMeasFaceReveal) {
    btnMeasFaceReveal.classList.toggle('active', s.faceAutoReveal);
    btnMeasFaceReveal.setAttribute('aria-pressed', String(s.faceAutoReveal));
  }
  if (btnMeasTether) {
    btnMeasTether.classList.toggle('active', s.showTether);
    btnMeasTether.setAttribute('aria-pressed', String(s.showTether));
  }
  if (btnMeasAnglePlane) {
    btnMeasAnglePlane.classList.toggle('active', s.showAnglePlane);
    btnMeasAnglePlane.setAttribute('aria-pressed', String(s.showAnglePlane));
  }
}

function applyMeasureVisualSettingsUpdate(partial: Partial<MeasureVisualSettings>): void {
  measureVisualSettings = {
    ...measureVisualSettings,
    ...partial,
    filters: partial.filters
      ? { ...measureVisualSettings.filters, ...partial.filters }
      : { ...measureVisualSettings.filters },
  };
  renderer3d.setMeasureVisualSettings(measureVisualSettings);
  syncMeasureOptionsUi();
  updateOverlayStackOffsets();
}

function appendMeasureSvgNode(
  parent: SVGElement,
  tag: string,
  attrs: Record<string, string | number>
): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  parent.appendChild(el);
  return el;
}

function renderMeasureLoupe(
  frame: MeasureOverlayFrame,
  isLight: boolean,
  svg: SVGSVGElement
): void {
  if (!measureLoupeCanvas) return;
  const cursor = frame.cursor;
  if (!frame.settings.loupeEnabled || !cursor || frame.isDragging || frame.width <= 0 || frame.height <= 0) {
    measureLoupeCanvas.classList.add('hidden');
    return;
  }
  const cx = cursor.x;
  const cy = cursor.y;
  const size = 148;
  const r = size / 2;
  const lx = cx > frame.width - 210 ? cx - 108 : cx + 108;
  const ly = cy < 165 ? cy + 92 : cy - 86;
  const ang = Math.atan2(ly - cy, lx - cx);
  appendMeasureSvgNode(svg, 'line', {
    x1: cx.toFixed(1),
    y1: cy.toFixed(1),
    x2: (lx - Math.cos(ang) * r).toFixed(1),
    y2: (ly - Math.sin(ang) * r).toFixed(1),
    stroke: frame.subMode === 'wall' ? '#ec4899' : isLight ? '#0284c7' : '#38bdf8',
    'stroke-width': '1.3',
    'stroke-dasharray': '3 3',
    opacity: '0.78',
  });

  measureLoupeCanvas.classList.remove('hidden');
  measureLoupeCanvas.style.left = `${(lx - r).toFixed(1)}px`;
  measureLoupeCanvas.style.top = `${(ly - r).toFixed(1)}px`;

  const ctx = measureLoupeCanvas.getContext('2d');
  if (!ctx) return;
  const zoom = frame.settings.loupeZoom;
  const dprX = canvas3d.width / Math.max(1, frame.width);
  const dprY = canvas3d.height / Math.max(1, frame.height);
  const srcW = (size / zoom) * dprX;
  const srcH = (size / zoom) * dprY;

  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(r, r, r - 2, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = isLight ? '#f8fafc' : '#0f172a';
  ctx.fillRect(0, 0, size, size);
  try {
    ctx.drawImage(
      canvas3d,
      cx * dprX - srcW * 0.5,
      cy * dprY - srcH * 0.5,
      srcW,
      srcH,
      0,
      0,
      size,
      size
    );
  } catch {
    // Ignore transient zero-sized canvas frames
  }

  // Magnified highlighted circle rims inside the loupe
  for (const rim of frame.circleRims) {
    if (!rim.highlighted && !rim.radiusActive) continue;
    if (rim.points.length < 3) continue;
    ctx.beginPath();
    for (let i = 0; i < rim.points.length; i++) {
      const pt = rim.points[i];
      const dx = r + (pt[0] - cx) * zoom;
      const dy = r + (pt[1] - cy) * zoom;
      if (i === 0) ctx.moveTo(dx, dy);
      else ctx.lineTo(dx, dy);
    }
    ctx.closePath();
    ctx.strokeStyle = isLight ? '#db2777' : '#f43f5e';
    ctx.lineWidth = Math.max(1.8, Math.min(3.5, frame.settings.lineWidth * 0.85));
    ctx.stroke();
  }

  // Magnified snap candidates inside the loupe
  for (const cand of frame.candidates) {
    const dx = r + (cand.x - cx) * zoom;
    const dy = r + (cand.y - cy) * zoom;
    if (dx < -14 || dx > size + 14 || dy < -14 || dy > size + 14) continue;
    const col = getSnapMarkerColor(cand.kind, isLight);
    ctx.save();
    ctx.globalAlpha = Math.max(0.55, cand.opacity);
    ctx.beginPath();
    ctx.arc(dx, dy, cand.locked ? 7.2 : 5.2, 0, Math.PI * 2);
    ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dx, dy, cand.locked ? 5.0 : 3.6, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
    ctx.strokeStyle = isLight ? '#0f172a' : '#ffffff';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // Precision center crosshair
  ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.85)' : 'rgba(15,23,42,0.85)';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(r - 11, r);
  ctx.lineTo(r + 11, r);
  ctx.moveTo(r, r - 11);
  ctx.lineTo(r, r + 11);
  ctx.stroke();
  ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(r - 10, r);
  ctx.lineTo(r + 10, r);
  ctx.moveTo(r, r - 10);
  ctx.lineTo(r, r + 10);
  ctx.stroke();

  // Zoom pill inside bottom of loupe
  ctx.fillStyle = isLight ? 'rgba(241,245,249,0.92)' : 'rgba(15,23,42,0.86)';
  ctx.beginPath();
  ctx.roundRect(r - 22, size - 22, 44, 15, 7);
  ctx.fill();
  ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${zoom.toFixed(1)}×`, r, size - 14.5);

  ctx.restore();

  // Outer bezel ring
  ctx.beginPath();
  ctx.arc(r, r, r - 1.5, 0, Math.PI * 2);
  ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function renderMeasureOverlayFrame(frame: MeasureOverlayFrame | null): void {
  if (!measureOverlay || !measureReticleSvg) return;
  if (currentMode !== '3d') {
    if (measureLoupeCanvas) measureLoupeCanvas.classList.add('hidden');
    return;
  }
  const hasActiveLine = Boolean(frame?.activeLine);
  const hasCandidates = Boolean(frame && frame.candidates.length > 0);
  const hasRims = Boolean(frame && frame.circleRims.length > 0);
  const hasEdges = Boolean(frame && frame.hoveredFaceEdges.length > 0);
  if (!frame || (!measureMode && !hasActiveLine)) {
    measureReticleSvg.textContent = '';
    if (measureLoupeCanvas) measureLoupeCanvas.classList.add('hidden');
    if (!measureMode) {
      measureOverlay.classList.add('hidden');
      if (measureHoverPill) measureHoverPill.classList.add('hidden');
    }
    return;
  }
  if (!hasActiveLine && !hasCandidates && !hasRims && !hasEdges && !frame.cursor) {
    measureReticleSvg.textContent = '';
    if (measureLoupeCanvas) measureLoupeCanvas.classList.add('hidden');
    return;
  }

  measureOverlay.classList.remove('hidden');
  measureReticleSvg.textContent = '';

  const isLight =
    document.documentElement.dataset.theme === 'light' ||
    Boolean(document.body?.classList.contains('theme-light'));
  const halo = isLight ? '#ffffff' : '#0f172a';
  const lw = frame.settings.lineWidth;

  // 1. Face Auto-Reveal hovered face edges
  if (frame.hoveredFaceEdges.length > 0) {
    const faceStroke = isLight ? 'rgba(2, 132, 199, 0.42)' : 'rgba(56, 189, 248, 0.36)';
    for (const seg of frame.hoveredFaceEdges) {
      appendMeasureSvgNode(measureReticleSvg, 'line', {
        x1: seg[0].toFixed(1),
        y1: seg[1].toFixed(1),
        x2: seg[2].toFixed(1),
        y2: seg[3].toFixed(1),
        stroke: faceStroke,
        'stroke-width': '1.25',
        'stroke-linecap': 'round',
      });
    }
  }

  // 2. Highlighted 3D Circle Borders (Rim)
  for (const rim of frame.circleRims) {
    if (rim.points.length < 3) continue;
    const ptsAttr = rim.points.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    if (rim.highlighted || rim.radiusActive) {
      appendMeasureSvgNode(measureReticleSvg, 'polygon', {
        points: ptsAttr,
        fill: 'none',
        stroke: halo,
        'stroke-width': (Math.max(2.0, lw * 0.9) + 2.4).toFixed(1),
        'stroke-linejoin': 'round',
        opacity: '0.88',
      });
      appendMeasureSvgNode(measureReticleSvg, 'polygon', {
        points: ptsAttr,
        fill: 'none',
        stroke: isLight ? '#db2777' : '#f43f5e',
        'stroke-width': Math.max(2.0, lw * 0.9).toFixed(1),
        'stroke-linejoin': 'round',
      });
    } else if (rim.onHoveredFace) {
      appendMeasureSvgNode(measureReticleSvg, 'polygon', {
        points: ptsAttr,
        fill: 'none',
        stroke: isLight ? 'rgba(219, 39, 119, 0.55)' : 'rgba(244, 114, 182, 0.55)',
        'stroke-width': '1.4',
        'stroke-dasharray': '4 3',
        'stroke-linejoin': 'round',
      });
    }
  }

  // 3. 4-Tier Snap Candidates (Vtx / Mid / Cen / Rim / Fac)
  for (const cand of frame.candidates) {
    const col = getSnapMarkerColor(cand.kind, isLight);
    const x = cand.x;
    const y = cand.y;
    const sc = cand.scale;
    const op = cand.opacity.toFixed(2);

    if (cand.kind === 'vertex') {
      const r = (4.2 * sc).toFixed(1);
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r,
        fill: col,
        stroke: halo,
        'stroke-width': cand.locked ? '2.2' : '1.6',
        opacity: op,
      });
    } else if (cand.kind === 'midpoint') {
      const s = 4.8 * sc;
      appendMeasureSvgNode(measureReticleSvg, 'polygon', {
        points: `${x.toFixed(1)},${(y - s).toFixed(1)} ${(x + s).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + s).toFixed(1)} ${(x - s).toFixed(1)},${y.toFixed(1)}`,
        fill: col,
        stroke: halo,
        'stroke-width': cand.locked ? '2.0' : '1.5',
        opacity: op,
      });
    } else if (cand.kind === 'center') {
      const rOut = (5.6 * sc).toFixed(1);
      const rIn = (2.1 * sc).toFixed(1);
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rOut,
        fill: 'none',
        stroke: halo,
        'stroke-width': '3.0',
        opacity: op,
      });
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rOut,
        fill: 'none',
        stroke: col,
        'stroke-width': '1.6',
        opacity: op,
      });
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rIn,
        fill: col,
        opacity: op,
      });
    } else if (cand.kind === 'rim') {
      const r = (4.6 * sc).toFixed(1);
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r,
        fill: col,
        stroke: halo,
        'stroke-width': '2.2',
        opacity: op,
      });
    } else if (cand.kind === 'face_center') {
      const half = 4.4 * sc;
      appendMeasureSvgNode(measureReticleSvg, 'rect', {
        x: (x - half).toFixed(1),
        y: (y - half).toFixed(1),
        width: (half * 2).toFixed(1),
        height: (half * 2).toFixed(1),
        rx: '1.5',
        fill: isLight ? 'rgba(255,255,255,0.88)' : 'rgba(15,23,42,0.85)',
        stroke: halo,
        'stroke-width': '2.8',
        opacity: op,
      });
      appendMeasureSvgNode(measureReticleSvg, 'rect', {
        x: (x - half).toFixed(1),
        y: (y - half).toFixed(1),
        width: (half * 2).toFixed(1),
        height: (half * 2).toFixed(1),
        rx: '1.5',
        fill: 'none',
        stroke: col,
        'stroke-width': '1.6',
        opacity: op,
      });
      const cr = 2.6 * sc;
      appendMeasureSvgNode(measureReticleSvg, 'path', {
        d: `M ${(x - cr).toFixed(1)} ${y.toFixed(1)} L ${(x + cr).toFixed(1)} ${y.toFixed(1)} M ${x.toFixed(1)} ${(y - cr).toFixed(1)} L ${x.toFixed(1)} ${(y + cr).toFixed(1)}`,
        stroke: col,
        'stroke-width': '1.5',
        'stroke-linecap': 'round',
        opacity: op,
      });
    }
  }

  // 4. Optional Cursor-to-Snap Tether
  if (frame.settings.showTether && frame.cursor && frame.lockedSnap) {
    const tdx = frame.lockedSnap.x - frame.cursor.x;
    const tdy = frame.lockedSnap.y - frame.cursor.y;
    if (Math.hypot(tdx, tdy) > 6) {
      const col = getSnapMarkerColor(frame.lockedSnap.kind, isLight);
      appendMeasureSvgNode(measureReticleSvg, 'line', {
        x1: frame.cursor.x.toFixed(1),
        y1: frame.cursor.y.toFixed(1),
        x2: frame.lockedSnap.x.toFixed(1),
        y2: frame.lockedSnap.y.toFixed(1),
        stroke: halo,
        'stroke-width': '3.0',
        'stroke-dasharray': '3 3',
        opacity: '0.7',
      });
      appendMeasureSvgNode(measureReticleSvg, 'line', {
        x1: frame.cursor.x.toFixed(1),
        y1: frame.cursor.y.toFixed(1),
        x2: frame.lockedSnap.x.toFixed(1),
        y2: frame.lockedSnap.y.toFixed(1),
        stroke: col,
        'stroke-width': '1.4',
        'stroke-dasharray': '3 3',
      });
    }
  }

  // 5. Active Measurement Line & Badge (drawn on top of snap dots with true 1.0-5.0 px Line Width)
  const line = frame.activeLine;
  if (line) {
    const strokeCol =
      line.kind === 'radius'
        ? isLight
          ? '#db2777'
          : '#f43f5e'
        : line.kind === 'wall'
          ? isLight
            ? '#be185d'
            : '#f472b6'
          : line.kind === 'angle'
            ? isLight
              ? '#0284c7'
              : '#38bdf8'
            : isLight
              ? '#0284c7'
              : '#38bdf8';
    const dash = line.preview ? '6 4' : '';

    const drawStyledSegment = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      widthPx: number,
      col: string,
      dashArr = ''
    ) => {
      const haloAttrs: Record<string, string | number> = {
        x1: x1.toFixed(1),
        y1: y1.toFixed(1),
        x2: x2.toFixed(1),
        y2: y2.toFixed(1),
        stroke: halo,
        'stroke-width': (widthPx + 2.6).toFixed(1),
        'stroke-linecap': 'round',
        opacity: '0.88',
      };
      const mainAttrs: Record<string, string | number> = {
        x1: x1.toFixed(1),
        y1: y1.toFixed(1),
        x2: x2.toFixed(1),
        y2: y2.toFixed(1),
        stroke: col,
        'stroke-width': widthPx.toFixed(1),
        'stroke-linecap': 'round',
      };
      if (dashArr) {
        haloAttrs['stroke-dasharray'] = dashArr;
        mainAttrs['stroke-dasharray'] = dashArr;
      }
      appendMeasureSvgNode(measureReticleSvg, 'line', haloAttrs);
      appendMeasureSvgNode(measureReticleSvg, 'line', mainAttrs);
    };

    if (line.kind === 'angle' && line.apex) {
      drawStyledSegment(line.apex[0], line.apex[1], line.p1[0], line.p1[1], lw, strokeCol);
      if (line.p2) {
        drawStyledSegment(line.apex[0], line.apex[1], line.p2[0], line.p2[1], lw, strokeCol, dash);
      }
      if (line.arcPoints && line.arcPoints.length >= 2) {
        const arcPts = line.arcPoints.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
        appendMeasureSvgNode(measureReticleSvg, 'polyline', {
          points: arcPts,
          fill: 'none',
          stroke: halo,
          'stroke-width': (Math.max(1.5, lw * 0.8) + 2.2).toFixed(1),
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity: '0.85',
        });
        appendMeasureSvgNode(measureReticleSvg, 'polyline', {
          points: arcPts,
          fill: 'none',
          stroke: isLight ? '#d97706' : '#fbbf24',
          'stroke-width': Math.max(1.5, lw * 0.8).toFixed(1),
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        });
      }
      const endR = Math.max(3.6, lw * 1.15);
      for (const pt of [line.p1, line.apex, ...(line.p2 ? [line.p2] : [])]) {
        appendMeasureSvgNode(measureReticleSvg, 'circle', {
          cx: pt[0].toFixed(1),
          cy: pt[1].toFixed(1),
          r: endR.toFixed(1),
          fill: strokeCol,
          stroke: halo,
          'stroke-width': '1.8',
        });
      }
    } else if (line.p2) {
      drawStyledSegment(line.p1[0], line.p1[1], line.p2[0], line.p2[1], lw, strokeCol, dash);
      const endR = Math.max(3.8, lw * 1.2);
      for (const pt of [line.p1, line.p2]) {
        appendMeasureSvgNode(measureReticleSvg, 'circle', {
          cx: pt[0].toFixed(1),
          cy: pt[1].toFixed(1),
          r: endR.toFixed(1),
          fill: strokeCol,
          stroke: halo,
          'stroke-width': '1.8',
        });
      }
    } else {
      const endR = Math.max(4.0, lw * 1.2);
      appendMeasureSvgNode(measureReticleSvg, 'circle', {
        cx: line.p1[0].toFixed(1),
        cy: line.p1[1].toFixed(1),
        r: endR.toFixed(1),
        fill: strokeCol,
        stroke: halo,
        'stroke-width': '1.8',
      });
    }

    if (line.badgeAnchor && line.badgeText) {
      const bx = Math.max(44, Math.min(frame.width - 44, line.badgeAnchor[0]));
      const by = Math.max(18, Math.min(frame.height - 18, line.badgeAnchor[1]));
      const textLen = Math.max(46, line.badgeText.length * 6.8 + 14);
      appendMeasureSvgNode(measureReticleSvg, 'rect', {
        x: (bx - textLen * 0.5).toFixed(1),
        y: (by - 10).toFixed(1),
        width: textLen.toFixed(1),
        height: '20',
        rx: '10',
        fill: isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(15, 23, 42, 0.92)',
        stroke: strokeCol,
        'stroke-width': '1.3',
      });
      const txt = appendMeasureSvgNode(measureReticleSvg, 'text', {
        x: bx.toFixed(1),
        y: (by + 3.5).toFixed(1),
        'text-anchor': 'middle',
        fill: isLight ? '#0f172a' : '#f8fafc',
        'font-size': '10.5',
        'font-weight': '700',
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
      });
      txt.textContent = line.badgeText;
    }
  }

  // 6. Precision Loupe (3D only)
  renderMeasureLoupe(frame, isLight, measureReticleSvg);
}

function renderMeasureReticleSvg(hover: MeasureHoverState | null): void {
  if (!measureOverlay || !measureReticleSvg || !measureHoverPill) return;
  if (!hover || !measureMode) {
    measureHoverPill.classList.add('hidden');
    if (currentMode === '2d') {
      measureOverlay.classList.add('hidden');
      measureReticleSvg.textContent = '';
    }
    return;
  }

  measureOverlay.classList.remove('hidden');
  const x = hover.screenX;
  const y = hover.screenY;

  // In 2D mode, render the 2D SVG reticle here; in 3D mode, renderMeasureOverlayFrame owns #measure-reticle-svg.
  if (currentMode === '2d') {
    measureReticleSvg.textContent = '';
    const svgNS = 'http://www.w3.org/2000/svg';
    const isLight =
      document.documentElement.dataset.theme === 'light' ||
      Boolean(document.body?.classList.contains('theme-light'));
    const halo = isLight ? '#ffffff' : '#0f172a';
    if (hover.snapKind === 'vertex') {
      const col = isLight ? '#0284c7' : '#38bdf8';
      const bg = document.createElementNS(svgNS, 'circle');
      bg.setAttribute('cx', x.toFixed(1));
      bg.setAttribute('cy', y.toFixed(1));
      bg.setAttribute('r', '6');
      bg.setAttribute('fill', col);
      bg.setAttribute('stroke', halo);
      bg.setAttribute('stroke-width', '2');
      measureReticleSvg.appendChild(bg);
    } else if (hover.snapKind === 'midpoint') {
      const col = isLight ? '#d97706' : '#fbbf24';
      const poly = document.createElementNS(svgNS, 'polygon');
      poly.setAttribute(
        'points',
        `${x.toFixed(1)},${(y - 7).toFixed(1)} ${(x + 7).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + 7).toFixed(1)} ${(x - 7).toFixed(1)},${y.toFixed(1)}`
      );
      poly.setAttribute('fill', col);
      poly.setAttribute('stroke', halo);
      poly.setAttribute('stroke-width', '1.8');
      measureReticleSvg.appendChild(poly);
    } else if (hover.snapKind === 'center') {
      const col = isLight ? '#db2777' : '#ec4899';
      const outer = document.createElementNS(svgNS, 'circle');
      outer.setAttribute('cx', x.toFixed(1));
      outer.setAttribute('cy', y.toFixed(1));
      outer.setAttribute('r', '7.5');
      outer.setAttribute('fill', 'none');
      outer.setAttribute('stroke', halo);
      outer.setAttribute('stroke-width', '3');
      const ring = document.createElementNS(svgNS, 'circle');
      ring.setAttribute('cx', x.toFixed(1));
      ring.setAttribute('cy', y.toFixed(1));
      ring.setAttribute('r', '7.5');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', col);
      ring.setAttribute('stroke-width', '1.8');
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', x.toFixed(1));
      dot.setAttribute('cy', y.toFixed(1));
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', col);
      measureReticleSvg.append(outer, ring, dot);
    } else {
      const col = isLight ? '#475569' : '#cbd5e1';
      const outer = document.createElementNS(svgNS, 'circle');
      outer.setAttribute('cx', x.toFixed(1));
      outer.setAttribute('cy', y.toFixed(1));
      outer.setAttribute('r', '5.5');
      outer.setAttribute('fill', 'none');
      outer.setAttribute('stroke', halo);
      outer.setAttribute('stroke-width', '2.8');
      const ring = document.createElementNS(svgNS, 'circle');
      ring.setAttribute('cx', x.toFixed(1));
      ring.setAttribute('cy', y.toFixed(1));
      ring.setAttribute('r', '5.5');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', col);
      ring.setAttribute('stroke-width', '1.5');
      measureReticleSvg.append(outer, ring);
    }
  }

  // Format cursor tooltip pill
  const parts: string[] = [];
  if (hover.mode === 'wall') {
    const src = hover.wallSourceLabel ? ` (${hover.wallSourceLabel})` : '';
    if (hover.wallResult) {
      parts.push(`Wall${src}: ${formatMeasureLength(hover.wallResult.thickness, measureUnit)}`);
    } else {
      parts.push(`Wall${src}: —`);
    }
  } else {
    parts.push(formatSnapBadge(hover.snapKind));
    if (hover.radiusResult) {
      parts.push(`R ${formatMeasureLength(hover.radiusResult.radius, measureUnit)}`);
    } else if (hover.circle) {
      parts.push(
        hover.snapKind === 'rim'
          ? `R ${formatMeasureLength(hover.circle.radius, measureUnit)}`
          : `Ø${formatMeasureLength(hover.circle.diameter, measureUnit)}`
      );
    } else if (hover.snapKind === 'face_center') {
      parts.push('Surface Center');
    }
    if (hover.anglePlaneLabel) {
      parts.push(hover.anglePlaneLabel);
    } else if (!hover.radiusResult && hover.liveDistance !== null) {
      parts.push(formatMeasureLength(hover.liveDistance, measureUnit));
    }
  }
  measureHoverPill.textContent = parts.filter(Boolean).join(' · ');
  measureHoverPill.classList.remove('hidden');

  const vpW = Math.max(120, viewportContainer.clientWidth);
  const vpH = Math.max(120, viewportContainer.clientHeight);
  const pillW = Math.max(64, measureHoverPill.offsetWidth || 96);
  const pillH = Math.max(20, measureHoverPill.offsetHeight || 22);
  const loupeActive = currentMode === '3d' && measureVisualSettings.loupeEnabled;
  const clampedX = Math.max(8, Math.min(vpW - pillW - 8, x + 14));
  const rawY = loupeActive ? y + 18 : y - pillH - 10;
  const clampedY = Math.max(8, Math.min(vpH - pillH - 8, rawY));
  measureHoverPill.style.transform = `translate(${clampedX.toFixed(0)}px, ${clampedY.toFixed(0)}px)`;
}

function handleMeasureHover(hover: MeasureHoverState | null): void {
  renderMeasureReticleSvg(hover);
}

function getDisplayedMeasurementValueMm(state: MeasurementState): number | null {
  if (state.mode === 'wall') {
    return state.wallResult ? state.wallResult.thickness : null;
  }
  if (state.radiusResult) {
    return state.radiusResult.radius;
  }
  if (state.circlePairSpacing) {
    if (circleSpacingMode === 'min' && state.circlePairSpacing.minDist !== null) {
      return state.circlePairSpacing.minDist;
    }
    if (circleSpacingMode === 'max' && state.circlePairSpacing.maxDist !== null) {
      return state.circlePairSpacing.maxDist;
    }
    return state.circlePairSpacing.centerDist;
  }
  if (state.p1 && !state.p2 && state.circle1) {
    return state.circle1.diameter;
  }
  return state.distance;
}

function buildSpatialMeasurementVector(state: MeasurementState) {
  return {
    p1: state.p1,
    p2: state.p2,
    distance: state.distance,
    mode: state.mode,
    apex: state.apex ?? null,
    angleDeg: state.angleDeg ?? null,
    anglePlaneLabel: state.anglePlaneLabel ?? null,
    radiusMm: state.radiusResult?.radius ?? null,
    snap1: state.snap1 ?? undefined,
    snap2: state.snap2 ?? undefined,
    axisLock: state.axisLock,
    wallNormal: state.wallResult?.entryNormal ?? null,
    circle1: state.circle1
      ? {
          diameter: state.circle1.diameter,
          radius: state.circle1.radius,
          segments: state.circle1.segments,
        }
      : null,
    circle2: state.circle2
      ? {
          diameter: state.circle2.diameter,
          radius: state.circle2.radius,
          segments: state.circle2.segments,
        }
      : null,
    faceAngleDeg: state.faceAngle && !state.faceAngle.isParallel ? state.faceAngle.angleDeg : null,
    parallelPerpDist: state.faceAngle?.isParallel ? state.faceAngle.perpDistance : null,
  };
}

function copyMeasurementText(text: string): void {
  const onCopied = () => {
    if (btnMeasCopy) {
      btnMeasCopy.textContent = 'Copied ✓';
      setTimeout(() => {
        if (btnMeasCopy) btnMeasCopy.textContent = 'Copy';
      }, 1400);
    }
    showActionToast(`Copied: ${text}`);
  };
  const tryExecCommandFallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) {
        onCopied();
        return;
      }
    } catch {
      // Fall through to honest manual copy hint
    }
    if (btnMeasCopy) {
      btnMeasCopy.textContent = 'Select';
      setTimeout(() => {
        if (btnMeasCopy) btnMeasCopy.textContent = 'Copy';
      }, 1800);
    }
    showActionToast('Clipboard blocked — select readout to copy');
  };

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(onCopied, tryExecCommandFallback);
  } else {
    tryExecCommandFallback();
  }
}

function renderKeptMeasurementPills(): void {
  if (!measureKeptOverlay) return;
  measureKeptOverlay.textContent = '';
  if (currentMode !== '3d' || keptMeasurements.length === 0) return;

  const { width, height } = renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return;
  const vp = renderer3d.getViewProjectionMatrix();

  for (const km of keptMeasurements) {
    if (km.is2d) continue;
    const proj = projectWorldToScreen(km.anchor, vp, width, height);
    if (!proj || !proj.inView) continue;
    const pill = document.createElement('div');
    pill.className = 'meas-kept-pill';
    pill.textContent = `${km.id}: ${km.label}`;
    pill.style.left = `${Math.max(36, Math.min(width - 36, proj.x)).toFixed(1)}px`;
    pill.style.top = `${Math.max(16, Math.min(height - 16, proj.y)).toFixed(1)}px`;
    measureKeptOverlay.appendChild(pill);
  }
}

function collectVisibleMeasurementCallouts(): VisibleMeasurementCallout[] {
  if (currentMode !== '3d' || keptMeasurements.length === 0) return [];
  const { width, height } = renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return [];
  const vp = renderer3d.getViewProjectionMatrix();
  const out: VisibleMeasurementCallout[] = [];
  for (const km of keptMeasurements) {
    if (km.is2d) continue;
    const proj = projectWorldToScreen(km.anchor, vp, width, height);
    if (!proj || !proj.inView) continue;
    out.push({
      id: km.id,
      label: km.label,
      normX: proj.x / width,
      normY: proj.y / height,
    });
  }
  return out;
}

function renderSavedMeasurementsList(): void {
  if (!measSavedWrap || !measSavedToggle || !measSavedList) return;
  const count = keptMeasurements.length;
  measSavedWrap.classList.toggle('hidden', count === 0);
  measSavedToggle.textContent = `Saved (${count}) ${savedListExpanded ? '▴' : '▾'}`;
  measSavedToggle.setAttribute('aria-expanded', String(savedListExpanded));
  measSavedList.classList.toggle('hidden', !savedListExpanded || count === 0);
  measSavedList.textContent = '';

  for (const km of keptMeasurements) {
    const row = document.createElement('div');
    row.className = 'meas-saved-row';
    const left = document.createElement('span');
    const idSpan = document.createElement('span');
    idSpan.className = 'meas-saved-id';
    idSpan.textContent = `${km.id} `;
    left.append(idSpan, document.createTextNode(km.label));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'meas-saved-del';
    del.title = `Delete ${km.id}`;
    del.textContent = '×';
    del.addEventListener('click', () => {
      keptMeasurements = keptMeasurements.filter((x) => x.id !== km.id);
      syncKeptMeasurementsToRenderers();
    });
    row.append(left, del);
    measSavedList.appendChild(row);
  }
  updateOverlayStackOffsets();
}

function syncKeptMeasurementsToRenderers(): void {
  renderer3d.setKeptMeasurements(keptMeasurements);
  viewer2d.setKeptMeasurements(keptMeasurements);
  renderKeptMeasurementPills();
  renderSavedMeasurementsList();
  handleMeasurementUpdate(currentMeasurement);
}

function clearAllKeptMeasurements(): void {
  if (keptMeasurements.length === 0) return;
  keptMeasurements = [];
  savedListExpanded = false;
  renderer3d.setKeptMeasurements([]);
  viewer2d.setKeptMeasurements([]);
  renderKeptMeasurementPills();
  renderSavedMeasurementsList();
}

function canKeepMeasurement(state: MeasurementState): boolean {
  if (keptMeasurements.length >= MAX_KEPT_MEASUREMENTS) return false;
  if (state.mode === 'angle') return Boolean(state.p1 && state.apex && state.p2 && typeof state.angleDeg === 'number');
  if (state.mode === 'wall') return Boolean(state.wallResult);
  return Boolean((state.p1 && state.p2 && state.distance !== null) || (state.p1 && state.circle1));
}

function keepActiveMeasurement(): void {
  const id = nextKeptMeasurementId(keptMeasurements);
  const p1 = currentMeasurement.p1;
  if (!id || !canKeepMeasurement(currentMeasurement) || !p1) {
    showActionToast(`Saved limit (${MAX_KEPT_MEASUREMENTS}/${MAX_KEPT_MEASUREMENTS}) reached`);
    return;
  }
  const s = currentMeasurement;
  const mode: MeasureSubMode = s.mode ?? '2pt';
  let label = '';
  let anchor: [number, number, number] = [p1[0], p1[1], p1[2]];
  if (mode === 'angle' && s.apex && s.p2 && typeof s.angleDeg === 'number') {
    label = `∠${s.angleDeg.toFixed(1)}°`;
    anchor = [s.apex[0], s.apex[1], s.apex[2]];
  } else if (mode === 'wall' && s.wallResult) {
    label = `Wall ${formatMeasureLength(s.wallResult.thickness, measureUnit)}`;
    anchor = [
      (s.wallResult.entryPoint[0] + s.wallResult.exitPoint[0]) * 0.5,
      (s.wallResult.entryPoint[1] + s.wallResult.exitPoint[1]) * 0.5,
      (s.wallResult.entryPoint[2] + s.wallResult.exitPoint[2]) * 0.5,
    ];
  } else if (s.p2 && s.distance !== null) {
    const val = getDisplayedMeasurementValueMm(s) ?? s.distance;
    label = s.radiusResult
      ? `R ${formatMeasureLength(s.radiusResult.radius, measureUnit)}`
      : formatMeasureLength(val, measureUnit);
    anchor = [
      (p1[0] + s.p2[0]) * 0.5,
      (p1[1] + s.p2[1]) * 0.5,
      (p1[2] + s.p2[2]) * 0.5,
    ];
  } else if (s.circle1) {
    label = `Ø${formatMeasureLength(s.circle1.diameter, measureUnit)}`;
  }

  keptMeasurements.push({
    id,
    mode,
    p1,
    p2: s.p2,
    apex: s.apex ?? null,
    distance: s.distance,
    angleDeg: s.angleDeg ?? null,
    circleDiameter: s.circle1?.diameter ?? null,
    label,
    anchor,
    is2d: currentMode === '2d',
  });
  syncKeptMeasurementsToRenderers();
  showActionToast(`Saved ${id}: ${label}`);
}

function handleMeasurementUpdate(state: MeasurementState): void {
  currentMeasurement = state;
  const is2d = currentMode === '2d';
  const subMode: MeasureSubMode = is2d ? '2pt' : (state.mode ?? renderer3d.getMeasureSubMode());
  const axisLock: MeasureAxisLock = is2d
    ? viewer2d.getMeasureAxisLock()
    : (state.axisLock ?? renderer3d.getMeasureAxisLock());
  const snapOn = is2d
    ? viewer2d.getMeasureSnapEnabled()
    : (state.snapEnabled ?? renderer3d.getMeasureSnapEnabled());

  if (btnMeasMode2pt) btnMeasMode2pt.classList.toggle('active', subMode === '2pt');
  if (btnMeasModeWall) {
    btnMeasModeWall.classList.toggle('hidden', is2d);
    btnMeasModeWall.classList.toggle('active', !is2d && subMode === 'wall');
  }
  if (btnMeasModeAngle) {
    btnMeasModeAngle.classList.toggle('hidden', is2d);
    btnMeasModeAngle.classList.toggle('active', !is2d && subMode === 'angle');
  }
  if (btnMeasSnap) {
    const effectiveSnap = subMode !== 'wall' && snapOn;
    btnMeasSnap.disabled = subMode === 'wall';
    btnMeasSnap.classList.toggle('active', effectiveSnap);
    btnMeasSnap.setAttribute('aria-pressed', String(effectiveSnap));
    btnMeasSnap.textContent = effectiveSnap ? 'Snap ✓' : 'Snap';
  }
  if (btnMeasUnit) {
    btnMeasUnit.textContent = measureUnit;
  }
  syncMeasureOptionsUi();
  if (measAxisRow) {
    measAxisRow.classList.toggle('hidden', subMode !== '2pt');
  }
  if (measAxisBar) {
    measAxisBar.querySelectorAll<HTMLButtonElement>('[data-axis]').forEach((btn) => {
      if (btn.dataset.axis === 'z') {
        btn.classList.toggle('hidden', is2d);
      }
      btn.classList.toggle('active', btn.dataset.axis === axisLock);
    });
  }
  if (btnMeasDelta) {
    btnMeasDelta.classList.toggle('hidden', is2d);
    const showDelta = renderer3d.getShowDeltaGuides();
    btnMeasDelta.classList.toggle('active', showDelta);
    btnMeasDelta.setAttribute('aria-pressed', String(showDelta));
  }

  if (!measureMode && !state.p1 && keptMeasurements.length === 0) {
    hudMeasure.classList.add('hidden');
    updateOverlayStackOffsets();
    return;
  }
  if (!measureMode && state.p1 && !state.p2 && !state.circle1 && keptMeasurements.length === 0) {
    hudMeasure.classList.add('hidden');
    updateOverlayStackOffsets();
    return;
  }

  hudMeasure.classList.remove('hidden');
  if (measureDetails) {
    measureDetails.textContent = '';
    measureDetails.classList.add('hidden');
  }
  if (measCircleSpacing) {
    measCircleSpacing.classList.add('hidden');
  }

  const copyValMm = getDisplayedMeasurementValueMm(state);
  const hasCopyable = copyValMm !== null || (subMode === 'angle' && typeof state.angleDeg === 'number');
  if (btnMeasCopy) {
    btnMeasCopy.classList.toggle('hidden', !hasCopyable);
  }
  if (btnMeasKeep) {
    const showKeep = hasCopyable;
    btnMeasKeep.classList.toggle('hidden', !showKeep);
    btnMeasKeep.disabled = keptMeasurements.length >= MAX_KEPT_MEASUREMENTS;
    btnMeasKeep.textContent =
      keptMeasurements.length >= MAX_KEPT_MEASUREMENTS ? `Keep (${MAX_KEPT_MEASUREMENTS}/${MAX_KEPT_MEASUREMENTS})` : 'Keep';
  }

  const appendDetail = (text: string, className?: string): void => {
    if (!measureDetails) return;
    const span = document.createElement('span');
    if (className) span.className = className;
    span.textContent = text;
    measureDetails.appendChild(span);
    measureDetails.classList.remove('hidden');
  };

  if (subMode === 'angle') {
    if (!state.p1) {
      measureText.textContent = 'Protractor: click 1st arm point...';
    } else if (!state.apex) {
      measureText.textContent = 'Protractor: click apex (vertex)...';
    } else if (!state.p2) {
      measureText.textContent = 'Protractor: click 2nd arm point...';
    } else if (typeof state.angleDeg === 'number') {
      measureText.textContent = `∠ ${state.angleDeg.toFixed(1)}°`;
      if (state.anglePlaneLabel) {
        appendDetail(state.anglePlaneLabel, 'meas-tag');
      }
      if (typeof state.reflexAngleDeg === 'number') {
        appendDetail(`reflex ${state.reflexAngleDeg.toFixed(1)}°`, 'meas-tag');
      }
    } else {
      measureText.textContent = state.angleMessage || 'Degenerate angle';
    }
  } else if (subMode === 'wall') {
    const srcTag = state.wallSourceLabel ? ` (${state.wallSourceLabel})` : '';
    if (state.wallResult) {
      measureText.textContent = `Wall${srcTag}: ${formatMeasureLength(state.wallResult.thickness, measureUnit)}`;
      const [x, y, z] = state.wallResult.entryPoint;
      appendDetail(`@ (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)})`);
    } else if (state.wallMessage) {
      measureText.textContent = `Wall${srcTag}: ${state.wallMessage}`;
    } else {
      measureText.textContent = state.highPolyHoverDisabled
        ? `Click face for wall thickness (high-poly)`
        : `Hover or click face for wall thickness${srcTag}...`;
    }
  } else if (!state.p1) {
    measureText.textContent = state.highPolyHoverDisabled
      ? 'Click to measure (high-poly)...'
      : is2d
        ? 'Click first point on 2D drawing...'
        : 'Click first point on mesh...';
  } else if (!state.p2 || state.distance === null) {
    if (state.circle1) {
      measureText.textContent = `Ø ${formatMeasureLength(state.circle1.diameter, measureUnit)}  (R ${formatMeasureLength(state.circle1.radius, measureUnit)})`;
      appendDetail(`inferred, ${state.circle1.segments}-gon`, 'meas-tag');
      if (state.circle1.lowResolution) {
        appendDetail(`flat-to-flat -${state.circle1.flatToFlatErrorPct.toFixed(1)}%`, 'meas-warn');
      }
      appendDetail('Click rim for Radius or 2nd point...');
    } else {
      const [x, y, z] = state.p1;
      const snapLabel = formatSnapBadge(state.snap1);
      measureText.textContent = is2d
        ? `P1 (${x.toFixed(2)}, ${y.toFixed(2)}) — click 2nd point...`
        : `P1 (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}) — click 2nd point...`;
      if (snapLabel) appendDetail(snapLabel, 'meas-tag');
    }
  } else {
    const dx = Math.abs(state.p2[0] - state.p1[0]);
    const dy = Math.abs(state.p2[1] - state.p1[1]);
    const dz = Math.abs(state.p2[2] - state.p1[2]);
    const spacing = state.circlePairSpacing;
    if (state.radiusResult) {
      measureText.textContent = `R ${formatMeasureLength(state.radiusResult.radius, measureUnit)}`;
      appendDetail(`Ø ${formatMeasureLength(state.radiusResult.diameter, measureUnit)} · Radius`, 'meas-tag');
    } else if (spacing && measCircleSpacing) {
      measCircleSpacing.classList.remove('hidden');
      const hasMinMax = spacing.minDist !== null && spacing.maxDist !== null;
      if (!hasMinMax && circleSpacingMode !== 'center') {
        circleSpacingMode = 'center';
      }
      measCircleSpacing.querySelectorAll<HTMLButtonElement>('[data-cspace]').forEach((btn) => {
        const mode = btn.dataset.cspace as CircleSpacingMode;
        btn.disabled = mode !== 'center' && !hasMinMax;
        btn.classList.toggle('active', mode === circleSpacingMode);
      });
      const label =
        circleSpacingMode === 'min'
          ? 'Min'
          : circleSpacingMode === 'max'
            ? 'Max'
            : 'Ctr';
      const val = getDisplayedMeasurementValueMm(state) ?? state.distance;
      measureText.textContent = `${label}: ${formatMeasureLength(val, measureUnit)}`;
    } else {
      const axisPrefix = axisLock !== 'free' ? `${axisLock.toUpperCase()}: ` : '';
      measureText.textContent = `${axisPrefix}${formatMeasureLength(state.distance, measureUnit)}`;
    }

    appendDetail(`ΔX ${formatMeasureLength(dx, measureUnit, false)}`, 'meas-dx');
    appendDetail(`ΔY ${formatMeasureLength(dy, measureUnit, false)}`, 'meas-dy');
    if (!is2d) {
      appendDetail(`ΔZ ${formatMeasureLength(dz, measureUnit, false)}`, 'meas-dz');
    }

    const s1 = formatSnapBadge(state.snap1);
    const s2 = formatSnapBadge(state.snap2);
    if (s1 || s2) {
      appendDetail(`${s1 || 'Surf'}→${s2 || 'Surf'}`, 'meas-tag');
    }
    if (!is2d && state.faceAngle) {
      if (state.faceAngle.isParallel && state.faceAngle.perpDistance !== null) {
        appendDetail(`⊥ ${formatMeasureLength(state.faceAngle.perpDistance, measureUnit)}`, 'meas-tag');
      } else {
        const approx = state.faceAngle.isNearParallel ? '~' : '';
        appendDetail(`${approx}∠ ${state.faceAngle.angleDeg.toFixed(1)}°`, 'meas-tag');
      }
    }
    if (state.circle1 && !state.radiusResult) {
      appendDetail(`C1 Ø${formatMeasureLength(state.circle1.diameter, measureUnit)}`, 'meas-tag');
    }
    if (state.circle2 && !state.radiusResult) {
      appendDetail(`C2 Ø${formatMeasureLength(state.circle2.diameter, measureUnit)}`, 'meas-tag');
    }
  }
  updateOverlayStackOffsets();
}

function getSupersedeKey(prefix = 'render'): string {
  const identity = currentProjectId || currentFileUri || currentDisplayName || 'model';
  return `${prefix}:${identity}`;
}

let isExportingStl = false;

function getActiveExportTargetId(): string | null {
  const isViewingHeadInDiff =
    (renderer3d.isDiffMode() || viewer2d.isDiffMode()) && activeDiffMode === 'head';
  if (isViewingHeadInDiff && timelineSelection?.fromId) {
    return timelineSelection.fromId;
  }
  return timelineSelection?.toId || activeIterationId;
}

function getActiveExportIterationId(): string | null {
  const targetId = getActiveExportTargetId();
  if (!targetId) return null;
  if (targetId === 'git_head') return 'git_head';
  const latest = getLatestTimelineIteration();
  if (latest && targetId === latest.id) return null;
  return targetId;
}

function getActiveExportVersionLabel(): string {
  const targetId = getActiveExportTargetId();
  if (targetId === 'git_head') return 'HEAD';
  if (targetId) {
    const matched = timelineIterations.find((it) => it.id === targetId);
    if (matched?.label) return matched.label;
  }
  const active = getActiveIterationSummary();
  if (active?.label) return active.label;
  const latest = getLatestTimelineIteration();
  if (latest?.label) return latest.label;
  return 'v1';
}

function getDefaultExportStlFilename(): string {
  const stem =
    (currentDisplayName || 'model.scad')
      .replace(/\.scad$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^\.+/, '') || 'model';
  const ver =
    getActiveExportVersionLabel()
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'v1';
  const versionSuffix = stem.toLowerCase().endsWith(`_${ver.toLowerCase()}`) ? '' : `_${ver}`;
  const viewName = extractOpenScadViewName(
    currentSourceCode,
    getActiveExportIterationId() ? undefined : customizerOverrides
  );
  const viewSuffix =
    viewName && !stem.toLowerCase().endsWith(`_${viewName.toLowerCase()}`)
      ? `_${viewName}`
      : '';
  return `${stem}${versionSuffix}${viewSuffix}.stl`;
}

function updateExportStlButtonState(): void {
  if (!btnExportStl) return;
  const hasModel = Boolean(currentProjectId || currentFileUri || currentSourceCode.trim().length > 0);
  const isEmpty = !emptyState.classList.contains('hidden');
  const shouldHide = isStandaloneMode || !hasModel || isEmpty;
  btnExportStl.classList.toggle('hidden', shouldHide);
  if (shouldHide) {
    btnExportStl.disabled = true;
    btnExportStl.classList.remove('exporting');
    btnExportStl.removeAttribute('aria-busy');
    return;
  }
  const is2d = currentMode === '2d';
  btnExportStl.disabled = isExportingStl || is2d;
  btnExportStl.classList.toggle('exporting', isExportingStl);
  btnExportStl.setAttribute('aria-busy', String(isExportingStl));

  const targetFileName = getDefaultExportStlFilename();

  if (isExportingStl) {
    btnExportStl.textContent = '';
    const spin = document.createElement('span');
    spin.className = 'btn-inline-spinner';
    spin.setAttribute('aria-hidden', 'true');
    btnExportStl.append(spin, document.createTextNode('Exporting…'));
    btnExportStl.title = `Exporting ${targetFileName} in background via OpenSCAD WASM…`;
  } else {
    btnExportStl.textContent = '\u21E9 Export STL';
    btnExportStl.title = is2d
      ? 'STL export is only available for 3D models'
      : `Export ${targetFileName} to workspace (OpenSCAD WASM)`;
  }
}

function setSpinner(
  visible: boolean,
  text = 'Rendering with OpenSCAD WASM...',
  cancellable = false
): void {
  spinnerText.textContent = text;
  spinner.classList.toggle('hidden', !visible);
  btnRender.disabled = visible;
  updateExportStlButtonState();
  if (btnCancelRender) {
    btnCancelRender.classList.toggle('hidden', !visible || !cancellable || isStandaloneMode);
    btnCancelRender.disabled = false;
  }
  if (!visible) {
    activeRequestKey = null;
  }
}

function showEmptyState(title: string, msg: string): void {
  emptyTitle.textContent = title;
  emptyMessage.textContent = msg;
  emptyState.classList.remove('hidden');
  updateExportStlButtonState();
}

function hideEmptyState(): void {
  emptyState.classList.add('hidden');
  updateExportStlButtonState();
}

function renderConsoleLogs(logs: LogEntry[], extraError?: string): void {
  consoleBody.innerHTML = '';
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
    consoleBody.appendChild(row);
  }
  consoleBadge.textContent = String(issues);
  consoleBadge.classList.toggle('hidden', issues === 0);
}

function syncDrawerWorkspaceLayout(): void {
  const customizerOpen = !customizerDrawer.classList.contains('hidden');
  workspaceEl?.classList.toggle('dual-drawers-open', customizerOpen && historyDrawerOpen);
  renderer3d.resize();
}

function setCustomizerDrawerOpen(open: boolean, source: 'user' | 'history_auto'): void {
  customizerDrawer.classList.toggle('hidden', !open);
  btnCustomizer.classList.toggle('active', open);
  if (source === 'user') {
    customizerOpenedByUser = open;
    customizerAutoOpenedForHistory = false;
    if (isViewingHistoricalIteration()) {
      customizerUserDismissedWhileHistorical = !open;
    }
  } else {
    customizerAutoOpenedForHistory = open;
  }
  syncDrawerWorkspaceLayout();
}

interface CustomizerRenderDiffContext {
  fromLabel: string;
  toLabel: string;
  fromParameters?: CustomizerParameter[];
  fromOverrides?: Record<string, ParameterValue>;
  fromParameterState?: Record<string, ParameterValue>;
}

function updateHistoricalCustomizerGuard(): void {
  const historical = isViewingHistoricalIteration();
  customizerDrawer.classList.toggle('customizer-readonly', historical);
  if (customizerReadonlyBadge) {
    customizerReadonlyBadge.classList.toggle('hidden', !historical);
  }
  if (customizerReadonlyBanner) {
    customizerReadonlyBanner.classList.toggle('hidden', !historical);
    if (historical) {
      const label = activeDiffRangeLabel
        ? `diff ${activeDiffRangeLabel}`
        : (getActiveIterationSummary()?.label ?? 'historical iteration');
      customizerReadonlyBanner.textContent =
        `Viewing ${label} — Params are read-only. Switch to latest iteration to edit parameters.`;
    }
  }
  const controls = customizerBody.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
    'input, select, button'
  );
  controls.forEach((ctrl) => {
    ctrl.disabled = historical;
    if (historical) {
      ctrl.title = 'Params are read-only on historical iterations — switch to latest iteration to edit';
    }
  });
  btnCustomizerReset.disabled = historical;
  btnCustomizerReset.title = historical
    ? 'Switch to latest iteration to reset parameters'
    : 'Reset Customizer parameters';
  btnCustomizerSave.disabled = historical;
  btnCustomizerSave.title = historical
    ? 'Switch to latest iteration to save parameters to file'
    : 'Save Customizer parameters to .scad file';
  btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);

  // Automatically display read-only Params side-by-side next to History when navigating old versions
  if (historical) {
    if (
      historyDrawerOpen &&
      !customizerUserDismissedWhileHistorical &&
      customizerDrawer.classList.contains('hidden')
    ) {
      setCustomizerDrawerOpen(true, 'history_auto');
    }
  } else {
    customizerUserDismissedWhileHistorical = false;
    if (customizerAutoOpenedForHistory && !customizerOpenedByUser) {
      setCustomizerDrawerOpen(false, 'history_auto');
    }
  }
}

function buildBaselineParametersForDiff(
  diffCtx: CustomizerRenderDiffContext
): { params: CustomizerParameter[]; overrides: Record<string, ParameterValue> } {
  if (diffCtx.fromParameters && diffCtx.fromParameters.length > 0) {
    return {
      params: diffCtx.fromParameters,
      overrides: diffCtx.fromOverrides ?? {},
    };
  }
  const state = diffCtx.fromParameterState ?? diffCtx.fromOverrides ?? {};
  const synth: CustomizerParameter[] = Object.keys(state).map((name) => {
    const val = state[name];
    const type: CustomizerParameter['type'] =
      typeof val === 'boolean'
        ? 'boolean'
        : typeof val === 'number'
          ? 'number'
          : Array.isArray(val)
            ? 'vector'
            : 'string';
    return { name, section: 'Parameters', description: '', type, value: val, line: 0 };
  });
  return { params: synth, overrides: {} };
}

interface CustomizerRenderOptions {
  missingMetadata?: boolean;
  baselineMissingMetadata?: boolean;
  versionLabel?: string;
  baselineLabel?: string;
}

let lastCustomizerRenderArgs: {
  parameters: CustomizerParameter[];
  activeOverrides: Record<string, ParameterValue>;
  diffCtx?: CustomizerRenderDiffContext;
  options?: CustomizerRenderOptions;
} | null = null;

function createMissingMetadataNote(titleText: string, bodyText: string): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'param-missing-metadata-note';
  box.dataset.missingMetadata = 'true';
  const titleEl = document.createElement('div');
  titleEl.className = 'param-missing-metadata-title';
  titleEl.textContent = titleText;
  box.appendChild(titleEl);
  const bodyEl = document.createElement('p');
  bodyEl.className = 'param-missing-metadata-body';
  bodyEl.textContent = bodyText;
  box.appendChild(bodyEl);
  return box;
}

function renderCustomizerUI(
  parameters: CustomizerParameter[],
  activeOverrides: Record<string, ParameterValue> = customizerOverrides,
  diffCtx?: CustomizerRenderDiffContext,
  options?: CustomizerRenderOptions
): void {
  lastCustomizerRenderArgs = {
    parameters,
    activeOverrides: { ...activeOverrides },
    diffCtx,
    options,
  };
  customizerBody.innerHTML = '';
  btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);

  if (options?.missingMetadata) {
    const label = options.versionLabel || getActiveIterationSummary()?.label || 'this version';
    customizerBody.appendChild(
      createMissingMetadataNote(
        'No historical metadata',
        `No historical parameter metadata is stored for ${label}. Older versions without stored parameter metadata cannot display variable states or parameter diffs.`
      )
    );
    updateHistoricalCustomizerGuard();
    updateExportStlButtonState();
    return;
  }

  if (options?.baselineMissingMetadata) {
    const fromLbl = options.baselineLabel || diffCtx?.fromLabel || 'the base version';
    const toLbl = options.versionLabel || diffCtx?.toLabel || 'the target version';
    customizerBody.appendChild(
      createMissingMetadataNote(
        'No historical metadata for base version',
        `No historical parameter metadata is stored for ${fromLbl}. Showing ${toLbl}'s parameters without a variable diff.`
      )
    );
  }

  const snapshot = buildIterationParameterSnapshot(parameters, activeOverrides);
  const diffItems: ParameterDiffItem[] | null =
    diffCtx && !options?.baselineMissingMetadata
      ? (() => {
          const baseline = buildBaselineParametersForDiff(diffCtx);
          return diffIterationParameters(
            baseline.params,
            baseline.overrides,
            parameters,
            activeOverrides
          );
        })()
      : null;
  const diffByName = new Map<string, ParameterDiffItem>();
  if (diffItems) {
    for (const item of diffItems) {
      diffByName.set(item.name, item);
    }
  }

  const removedItems = diffItems ? diffItems.filter((item) => item.status === 'removed') : [];

  if (snapshot.parameterEntries.length === 0 && removedItems.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No top-level Customizer parameters found in this .scad file.';
    customizerBody.appendChild(p);
    updateHistoricalCustomizerGuard();
    updateExportStlButtonState();
    return;
  }

  if (diffItems && diffCtx) {
    const addedCount = diffItems.filter((i) => i.status === 'added').length;
    const changedCount = diffItems.filter((i) => i.status === 'changed').length;
    const removedCount = removedItems.length;
    if (addedCount > 0 || changedCount > 0 || removedCount > 0) {
      const summaryEl = document.createElement('div');
      summaryEl.className = 'param-diff-summary';
      const lbl = document.createElement('span');
      lbl.className = 'param-diff-summary-label';
      lbl.textContent = `${diffCtx.fromLabel} → ${diffCtx.toLabel}:`;
      summaryEl.appendChild(lbl);
      if (addedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-added';
        b.textContent = `+${addedCount} added`;
        summaryEl.appendChild(b);
      }
      if (changedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-changed';
        b.textContent = `${changedCount} changed`;
        summaryEl.appendChild(b);
      }
      if (removedCount > 0) {
        const b = document.createElement('span');
        b.className = 'param-diff-badge param-diff-badge-removed';
        b.textContent = `-${removedCount} removed`;
        summaryEl.appendChild(b);
      }
      customizerBody.appendChild(summaryEl);
    }
  }

  type RenderRow =
    | { kind: 'active'; entry: IterationParameterEntry; diff?: ParameterDiffItem }
    | { kind: 'removed'; diff: ParameterDiffItem };

  const bySection = new Map<string, RenderRow[]>();
  for (const entry of snapshot.parameterEntries) {
    const arr = bySection.get(entry.section) ?? [];
    arr.push({ kind: 'active', entry, diff: diffByName.get(entry.name) });
    bySection.set(entry.section, arr);
  }
  for (const rem of removedItems) {
    const secName = rem.section || 'Parameters';
    const arr = bySection.get(secName) ?? [];
    arr.push({ kind: 'removed', diff: rem });
    bySection.set(secName, arr);
  }

  const scheduleRender = (): void => {
    if (isViewingHistoricalIteration()) {
      return;
    }
    renderGeneration++;
    liveCustomizerOverrides = { ...customizerOverrides };
    if (customizerDebounce) clearTimeout(customizerDebounce);
    customizerDebounce = setTimeout(() => {
      customizerDebounce = undefined;
      if (isViewingHistoricalIteration()) return;
      // Live Customizer slider drags intentionally omit recordTrigger so noisy drags are not recorded
      void requestServerRender(true);
    }, 250);
  };

  const appendDiffBadge = (parent: HTMLElement, status: ParameterDiffItem['status']): void => {
    if (status === 'unchanged') return;
    const badge = document.createElement('span');
    badge.className = `param-diff-badge param-diff-badge-${status}`;
    badge.textContent =
      status === 'added' ? '+ Added' : status === 'removed' ? '− Removed' : 'Changed';
    parent.appendChild(badge);
  };

  for (const [section, list] of bySection.entries()) {
    const secEl = document.createElement('div');
    secEl.className = 'param-section';
    const title = document.createElement('div');
    title.className = 'param-section-title';
    title.textContent = section;
    secEl.appendChild(title);

    for (const row of list) {
      if (row.kind === 'removed') {
        const beforeEntry = row.diff.before;
        const field = document.createElement('div');
        field.className = 'param-field param-field-removed';
        field.dataset.paramName = row.diff.name;
        field.dataset.paramStatus = 'removed';
        const labelRow = document.createElement('div');
        labelRow.className = 'param-label-row';
        const labelLeft = document.createElement('span');
        labelLeft.className = 'param-label-left';
        const label = document.createElement('label');
        label.className = 'param-name';
        label.textContent = row.diff.name;
        labelLeft.appendChild(label);
        appendDiffBadge(labelLeft, 'removed');
        labelRow.appendChild(labelLeft);
        field.appendChild(labelRow);

        const prevBox = document.createElement('div');
        prevBox.className = 'param-removed-value';
        prevBox.textContent = `${diffCtx?.fromLabel ?? 'Before'}: ${
          beforeEntry ? formatParameterStateValue(beforeEntry.value) : '—'
        }`;
        field.appendChild(prevBox);
        secEl.appendChild(field);
        continue;
      }

      const param = row.entry;
      const val = param.value;
      const diffStatus = row.diff?.status ?? 'unchanged';

      const field = document.createElement('div');
      field.className = 'param-field';
      field.dataset.paramName = param.name;
      field.dataset.paramStatus = diffStatus;
      if (diffStatus === 'added') field.classList.add('param-field-added');
      else if (diffStatus === 'changed') field.classList.add('param-field-changed');

      const labelRow = document.createElement('div');
      labelRow.className = 'param-label-row';
      const labelLeft = document.createElement('span');
      labelLeft.className = 'param-label-left';
      const label = document.createElement('label');
      label.className = 'param-name';
      label.textContent = param.name;
      if (param.description) label.title = param.description;
      labelLeft.appendChild(label);
      appendDiffBadge(labelLeft, diffStatus);
      labelRow.appendChild(labelLeft);
      field.appendChild(labelRow);

      if (param.type === 'boolean') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(val);
        input.addEventListener('change', () => {
          customizerOverrides[param.name] = input.checked;
          scheduleRender();
        });
        labelRow.appendChild(input);
      } else if (param.type === 'enum' && param.options) {
        const select = document.createElement('select');
        select.className = 'param-input';
        let matchedOption = false;
        for (const opt of param.options) {
          const optEl = document.createElement('option');
          optEl.value = String(opt.value);
          optEl.textContent = opt.label;
          if (String(val) === String(opt.value)) {
            optEl.selected = true;
            matchedOption = true;
          }
          select.appendChild(optEl);
        }
        if (!matchedOption) {
          const fallbackOpt = document.createElement('option');
          fallbackOpt.value = String(val);
          fallbackOpt.textContent = String(val);
          fallbackOpt.selected = true;
          select.appendChild(fallbackOpt);
        }
        select.addEventListener('change', () => {
          const matched = param.options?.find((o) => String(o.value) === select.value);
          customizerOverrides[param.name] = matched ? matched.value : select.value;
          updateExportStlButtonState();
          scheduleRender();
        });
        field.appendChild(select);
      } else if (param.type === 'number') {
        const numVal = Number(val);
        const valDisplay = document.createElement('span');
        valDisplay.className = 'param-value';
        valDisplay.textContent = String(numVal);
        labelRow.appendChild(valDisplay);

        if (param.min !== undefined && param.max !== undefined && param.max > param.min) {
          const slider = document.createElement('input');
          slider.type = 'range';
          slider.className = 'param-slider';
          slider.min = String(param.min);
          slider.max = String(param.max);
          slider.step = String(
            param.step && param.step > 0 ? param.step : (param.max - param.min) / 100
          );
          slider.value = String(numVal);
          slider.addEventListener('input', () => {
            const v = Number(slider.value);
            valDisplay.textContent = String(v);
            customizerOverrides[param.name] = v;
            scheduleRender();
          });
          field.appendChild(slider);
        } else {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          if (param.step !== undefined && param.step > 0) input.step = String(param.step);
          input.value = String(numVal);
          input.addEventListener('change', () => {
            const v = Number(input.value);
            if (!Number.isNaN(v)) {
              valDisplay.textContent = String(v);
              customizerOverrides[param.name] = v;
              scheduleRender();
            }
          });
          field.appendChild(input);
        }
      } else if (param.type === 'vector' && Array.isArray(val)) {
        const vecRow = document.createElement('div');
        vecRow.className = 'param-vector-row';
        const vec = [...val];
        vec.forEach((v, idx) => {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          input.value = String(v);
          if (param.step !== undefined && param.step > 0) input.step = String(param.step);
          input.addEventListener('change', () => {
            const parsed = Number(input.value);
            if (!Number.isNaN(parsed)) {
              vec[idx] = parsed;
              customizerOverrides[param.name] = [...vec];
              scheduleRender();
            }
          });
          vecRow.appendChild(input);
        });
        field.appendChild(vecRow);
      } else {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'param-input';
        input.value = String(val);
        input.addEventListener('change', () => {
          customizerOverrides[param.name] = input.value;
          updateExportStlButtonState();
          scheduleRender();
        });
        field.appendChild(input);
      }

      if (diffStatus === 'changed' && row.diff?.before) {
        const prevLine = document.createElement('div');
        prevLine.className = 'param-diff-prev';
        prevLine.textContent = `${diffCtx?.fromLabel ?? 'Before'}: ${formatParameterStateValue(row.diff.before.value)} → ${formatParameterStateValue(val)}`;
        field.appendChild(prevLine);
      }

      secEl.appendChild(field);
    }

    customizerBody.appendChild(secEl);
  }

  updateHistoricalCustomizerGuard();
  updateExportStlButtonState();
}

function cacheViewerMesh(modelKey: string | null, iterId: string | undefined, mode: '3d' | '2d', dataText: string): void {
  if (!modelKey || !iterId || !dataText) return;
  const key = `${modelKey}:${iterId}`;
  viewerMeshCache.delete(key);
  viewerMeshCache.set(key, { mode, dataText });
  while (viewerMeshCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = viewerMeshCache.keys().next().value;
    if (oldest !== undefined) viewerMeshCache.delete(oldest);
    else break;
  }
}

function getCachedViewerMesh(iterId: string): { mode: '3d' | '2d'; dataText: string } | null {
  if (isStandaloneMode) {
    const entry = standaloneTimelineMap.get(iterId);
    if (entry?.dataText) {
      return { mode: entry.mode, dataText: entry.dataText };
    }
  }
  if (!currentModelKey) return null;
  return viewerMeshCache.get(`${currentModelKey}:${iterId}`) ?? null;
}

function makeViewerIterationCacheKey(
  modelKey: string,
  iterId: string,
  depsSha256: string | undefined
): string {
  return `${modelKey}:${iterId}:${depsSha256 || 'none'}`;
}

function cacheViewerIterationPayload(
  modelKey: string | null,
  iterId: string,
  depsSha256: string | undefined,
  payload: RenderPayload
): void {
  if (!modelKey || !iterId || !payload.ok || payload.isDiff || payload.meshDeferred) return;
  const key = makeViewerIterationCacheKey(modelKey, iterId, depsSha256);
  viewerIterationPayloadCache.delete(key);
  viewerIterationPayloadCache.set(key, payload);
  while (viewerIterationPayloadCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = viewerIterationPayloadCache.keys().next().value;
    if (oldest !== undefined) viewerIterationPayloadCache.delete(oldest);
    else break;
  }
}

function getCachedViewerIterationPayload(
  modelKey: string | null,
  iterId: string,
  depsSha256: string | undefined
): RenderPayload | null {
  if (!modelKey || !iterId) return null;
  const key = makeViewerIterationCacheKey(modelKey, iterId, depsSha256);
  const existing = viewerIterationPayloadCache.get(key);
  if (!existing) return null;
  viewerIterationPayloadCache.delete(key);
  viewerIterationPayloadCache.set(key, existing);
  return existing;
}

function makeViewerDiffCacheKey(
  modelKey: string,
  fromId: string,
  fromDepsSha256: string | undefined,
  toId: string,
  toDepsSha256: string | undefined,
  mode: DiffComputationMode
): string {
  return `${modelKey}:${fromId}:${fromDepsSha256 || 'none'}:${toId}:${toDepsSha256 || 'none'}:${mode}`;
}

function cacheViewerDiffPayload(
  modelKey: string | null,
  fromId: string,
  fromDepsSha256: string | undefined,
  toId: string,
  toDepsSha256: string | undefined,
  mode: DiffComputationMode,
  payload: RenderPayload
): void {
  if (
    !modelKey ||
    !payload.ok ||
    !payload.isDiff ||
    payload.meshDeferred ||
    payload.headMeshDeferred ||
    payload.unchangedMeshDeferred ||
    payload.addedMeshDeferred ||
    payload.removedMeshDeferred
  ) {
    return;
  }
  const key = makeViewerDiffCacheKey(modelKey, fromId, fromDepsSha256, toId, toDepsSha256, mode);
  viewerDiffPayloadCache.delete(key);
  viewerDiffPayloadCache.set(key, payload);
  while (viewerDiffPayloadCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = viewerDiffPayloadCache.keys().next().value;
    if (oldest !== undefined) viewerDiffPayloadCache.delete(oldest);
    else break;
  }
}

function getCachedViewerDiffPayload(
  modelKey: string | null,
  fromId: string,
  fromDepsSha256: string | undefined,
  toId: string,
  toDepsSha256: string | undefined,
  mode: DiffComputationMode
): RenderPayload | null {
  if (!modelKey) return null;
  const key = makeViewerDiffCacheKey(modelKey, fromId, fromDepsSha256, toId, toDepsSha256, mode);
  const existing = viewerDiffPayloadCache.get(key);
  if (!existing) return null;
  viewerDiffPayloadCache.delete(key);
  viewerDiffPayloadCache.set(key, existing);
  return existing;
}

function clearViewerRevisionCaches(): void {
  viewerMeshCache.clear();
  viewerIterationPayloadCache.clear();
  viewerDiffPayloadCache.clear();
}

function getNormalizedSelectionIndices(sel: TimelineSelection | null): { fromIdx: number; toIdx: number } {
  if (!sel || timelineIterations.length === 0) {
    const last = Math.max(0, timelineIterations.length - 1);
    return { fromIdx: last, toIdx: last };
  }
  let fromIdx = timelineIterations.findIndex((it) => it.id === sel.fromId);
  let toIdx = timelineIterations.findIndex((it) => it.id === sel.toId);
  if (fromIdx < 0 && toIdx < 0) {
    const last = timelineIterations.length - 1;
    return { fromIdx: last, toIdx: last };
  }
  if (fromIdx < 0) fromIdx = toIdx;
  if (toIdx < 0) toIdx = fromIdx;
  if (fromIdx > toIdx) {
    return { fromIdx: toIdx, toIdx: fromIdx };
  }
  return { fromIdx, toIdx };
}

function getDisplayDescendingIterations(): IterationSummary[] {
  return toDisplayDescendingIterations(timelineIterations);
}

function getSelectionDescIndices(
  sel: TimelineSelection | null,
  descIterations: readonly IterationSummary[]
): { toDescIdx: number; fromDescIdx: number } {
  if (descIterations.length === 0) {
    return { toDescIdx: 0, fromDescIdx: 0 };
  }
  const { fromIdx, toIdx } = getNormalizedSelectionIndices(sel);
  const last = descIterations.length - 1;
  // Chronological [0..last] reverses to descending [last..0], so toIdx >= fromIdx => toDescIdx <= fromDescIdx
  const toDescIdx = Math.max(0, Math.min(last, last - toIdx));
  const fromDescIdx = Math.max(0, Math.min(last, last - fromIdx));
  return { toDescIdx, fromDescIdx };
}

function setHistoryDrawerOpen(open: boolean, userAction = false): void {
  if (!historyDrawer) return;
  if (userAction) {
    historyDrawerUserToggled = true;
  }
  historyDrawerOpen = open;
  historyDrawer.classList.toggle('hidden', !open);
  btnHistory?.classList.toggle('active', open);
  if (open) {
    if (
      isViewingHistoricalIteration() &&
      !customizerUserDismissedWhileHistorical &&
      customizerDrawer.classList.contains('hidden')
    ) {
      setCustomizerDrawerOpen(true, 'history_auto');
    } else {
      syncDrawerWorkspaceLayout();
    }
    positionTimelineThumbsAndRange();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => positionTimelineThumbsAndRange());
    }
  } else {
    if (customizerAutoOpenedForHistory && !customizerOpenedByUser) {
      setCustomizerDrawerOpen(false, 'history_auto');
    } else {
      syncDrawerWorkspaceLayout();
    }
  }
}

function updateHudChangeDescription(): void {
  if (!hudChangeDesc) return;
  const isDiff = renderer3d.isDiffMode() || viewer2d.isDiffMode();
  let text = '';
  let tooltip = '';
  let accent: 'none' | 'to' | 'from' = 'none';

  if (isDiff) {
    const toDesc = activeDiffToDescription?.trim() || '';
    const fromDesc = activeDiffFromDescription?.trim() || '';
    if (activeDiffMode === 'head') {
      if (fromDesc) {
        text = `${activeDiffFromLabel}: ${fromDesc}`;
        accent = 'from';
      } else if (toDesc) {
        text = `${activeDiffToLabel}: ${toDesc}`;
        accent = 'to';
      }
    } else if (toDesc) {
      text = `${activeDiffToLabel}: ${toDesc}`;
      accent = 'to';
    } else if (fromDesc) {
      text = `${activeDiffFromLabel}: ${fromDesc}`;
      accent = 'from';
    }
    const lines: string[] = [];
    if (toDesc) lines.push(`${activeDiffToLabel}: ${toDesc}`);
    if (fromDesc) lines.push(`${activeDiffFromLabel}: ${fromDesc}`);
    tooltip = lines.join('\n');
  } else {
    const activeIter = getActiveIterationSummary();
    const singleDesc = (activeIter?.description ?? activeSingleDescription ?? '').trim();
    if (singleDesc) {
      text = singleDesc;
      tooltip = singleDesc;
    }
  }

  hudChangeDesc.textContent = text;
  hudChangeDesc.title = tooltip;
  hudChangeDesc.classList.toggle('hidden', !text);
  hudChangeDesc.classList.toggle('hud-change-desc-to', accent === 'to');
  hudChangeDesc.classList.toggle('hud-change-desc-from', accent === 'from');
  viewportContainer.classList.toggle('has-hud-desc', Boolean(text));
  updateOverlayStackOffsets();
}

function syncSplitWipeUi(): void {
  const isDiff = renderer3d.isDiffMode() || viewer2d.isDiffMode();
  viewportContainer.classList.toggle('diff-active', isDiff);
  updateHudChangeDescription();

  if (diffModeBar) {
    diffModeBar.classList.toggle('hidden', !isDiff);
  }
  const splitEligible = isDiff && activeDiffViewStyle === 'split' && activeDiffMode === 'overlay';

  btnDiffViewSplit?.classList.toggle('active', activeDiffViewStyle === 'split');
  btnDiffViewCsg?.classList.toggle('active', activeDiffViewStyle === 'csg');
  if (btnDiffXRay) {
    const is2d = currentMode === '2d';
    btnDiffXRay.disabled = is2d;
    btnDiffXRay.classList.toggle('active', !is2d && xrayMode);
  }
  if (diffXRayState) {
    diffXRayState.textContent = currentMode === '2d' ? 'N/A' : xrayMode ? 'On' : 'Off';
  }

  renderer3d.setSplitWipeMode(splitEligible, splitWipeRatio, splitWipeRightMode);
  viewer2d.setSplitWipeMode(splitEligible, splitWipeRatio, splitWipeRightMode);

  if (splitCurtain) {
    splitCurtain.classList.toggle('hidden', !splitEligible);
    splitCurtain.style.left = `${(splitWipeRatio * 100).toFixed(2)}%`;
    splitCurtain.setAttribute('aria-valuenow', String(Math.round(splitWipeRatio * 100)));
  }
  if (splitLabelLeft) {
    splitLabelLeft.classList.toggle('hidden', !splitEligible);
    splitLabelLeft.textContent = `BEFORE (${activeDiffFromLabel})`;
    if (!splitEligible) {
      splitLabelLeft.style.top = '';
    }
  }
  if (splitLabelRight) {
    splitLabelRight.classList.toggle('hidden', !splitEligible);
    splitLabelRight.textContent =
      splitWipeRightMode === 'after'
        ? `AFTER (${activeDiffToLabel})`
        : activeDiffComputationMode === 'csg3'
          ? `CSG DIFF (${activeDiffToLabel})`
          : activeDiffSurfaceCounts
            ? `SURFACE DIFF (${activeDiffToLabel})`
            : `OVERLAY (${activeDiffToLabel})`;
  }
  if (splitRightWrap) {
    splitRightWrap.classList.toggle('hidden', !splitEligible);
  }
  if (btnSplitRightToggle) {
    btnSplitRightToggle.textContent =
      splitWipeRightMode === 'after'
        ? 'Clean After'
        : activeDiffComputationMode === 'csg3'
          ? 'CSG Diff'
          : activeDiffSurfaceCounts
            ? 'Surface Diff'
            : 'Overlay Diff';
  }
  if (diffDisplayModes) {
    diffDisplayModes.classList.toggle('hidden', !isDiff || splitEligible);
  }
  if (timelineLayerChips) {
    const showLayers = isDiff && (!splitEligible || splitWipeRightMode === 'csg');
    timelineLayerChips.classList.toggle('hidden', !showLayers);
  }
  updateOverlayStackOffsets();
}

function setDiffViewStyle(style: DiffViewStyle): void {
  activeDiffViewStyle = style;
  if (style === 'split' && activeDiffMode !== 'overlay') {
    activeDiffMode = 'overlay';
    document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.diffMode === 'overlay');
    });
    renderer3d.setDiffDisplayMode('overlay');
  }
  syncSplitWipeUi();
}

function toggleSplitWipeRightMode(): void {
  splitWipeRightMode = splitWipeRightMode === 'csg' ? 'after' : 'csg';
  syncSplitWipeUi();
}

function updateSplitWipeRatioFromClientX(clientX: number): void {
  const rect = viewportContainer.getBoundingClientRect();
  if (rect.width <= 0) return;
  const nextRatio = Math.max(0.05, Math.min(0.95, (clientX - rect.left) / rect.width));
  splitWipeRatio = nextRatio;
  if (splitCurtain) {
    splitCurtain.style.left = `${(splitWipeRatio * 100).toFixed(2)}%`;
    splitCurtain.setAttribute('aria-valuenow', String(Math.round(splitWipeRatio * 100)));
  }
  renderer3d.setSplitWipeRatio(splitWipeRatio);
  viewer2d.setSplitWipeRatio(splitWipeRatio);
}

function applyDiffLayerVisibilityUi(): void {
  document.querySelectorAll<HTMLButtonElement>('.timeline-layer-chip').forEach((chip) => {
    const layer = chip.dataset.layer as keyof DiffLayerVisibility | undefined;
    if (!layer) return;
    const enabled = Boolean(diffLayerVisibility[layer]);
    chip.classList.toggle('active', enabled);
    chip.setAttribute('aria-pressed', String(enabled));
  });
  renderer3d.setDiffLayerVisibility(diffLayerVisibility);
  viewer2d.setDiffLayerVisibility(diffLayerVisibility);
}

function refreshTimelinePinDots(): void {
  if (!timelineTicksEl) return;
  const pinCounts = summarizePinCountsByIteration(spatialPins);
  timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick').forEach((btn) => {
    const iterId = btn.dataset.iterationId ?? '';
    const count = pinCounts[iterId] ?? 0;
    const metaRow = btn.querySelector<HTMLDivElement>('.timeline-tick-meta') ?? btn;
    let dot = btn.querySelector<HTMLSpanElement>('.timeline-tick-pin-dot');
    if (count > 0) {
      if (!dot) {
        dot = document.createElement('span');
        dot.className = 'timeline-tick-pin-dot';
        metaRow.appendChild(dot);
      }
      dot.textContent = `📍 ${count}`;
      dot.title = `${count} spatial pin${count === 1 ? '' : 's'} on this iteration`;
    } else if (dot) {
      dot.remove();
    }
  });
}

function positionTimelineThumbsAndRange(): void {
  if (!timelineTicksEl || !timelineTrack || !timelineThumbFrom || !timelineThumbTo || !timelineRangeBar) {
    return;
  }
  const tickButtons = Array.from(timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick'));
  if (tickButtons.length === 0) {
    timelineThumbFrom.classList.add('hidden');
    timelineThumbTo.classList.add('hidden');
    timelineRangeBar.style.height = '0px';
    if (vsliderRailBg) vsliderRailBg.style.height = '0px';
    if (vsliderNodesEl) vsliderNodesEl.innerHTML = '';
    return;
  }

  const desc = getDisplayDescendingIterations();
  const effectiveSel = timelineDragSelection ?? timelineSelection;
  const { toDescIdx, fromDescIdx } = getSelectionDescIndices(effectiveSel, desc);
  const isDiffSel = toDescIdx < fromDescIdx;

  const centers = tickButtons.map((btn) => btn.offsetTop + btn.offsetHeight / 2);
  const firstY = centers[0] ?? 0;
  const lastY = centers[centers.length - 1] ?? firstY;

  if (vsliderRailBg) {
    vsliderRailBg.style.top = `${firstY}px`;
    vsliderRailBg.style.height = `${Math.max(0, lastY - firstY)}px`;
  }

  if (vsliderNodesEl) {
    vsliderNodesEl.innerHTML = '';
    for (let i = 0; i < centers.length; i++) {
      const iter = desc[i];
      const dot = document.createElement('span');
      dot.className = 'vslider-node';
      if (iter?.status === 'error') {
        dot.classList.add('vslider-node-error');
      } else if (iter?.trigger === 'git_head') {
        dot.classList.add('vslider-node-head');
      } else if (isDiffSel && i >= toDescIdx && i <= fromDescIdx) {
        dot.classList.add('vslider-node-in-range');
      }
      dot.style.top = `${centers[i]}px`;
      vsliderNodesEl.appendChild(dot);
    }
  }

  const toY = centers[Math.max(0, Math.min(centers.length - 1, toDescIdx))] ?? firstY;
  const fromY = centers[Math.max(0, Math.min(centers.length - 1, fromDescIdx))] ?? toY;

  timelineTrack.classList.toggle('is-diff', isDiffSel);
  timelineThumbTo.classList.remove('hidden');
  timelineThumbTo.style.top = `${toY}px`;
  timelineThumbTo.setAttribute('aria-valuemin', '0');
  timelineThumbTo.setAttribute('aria-valuemax', String(Math.max(0, centers.length - 1)));
  timelineThumbTo.setAttribute('aria-valuenow', String(toDescIdx));

  if (isDiffSel) {
    // Compare Mode: A (red, older) and B (green, newer) strictly separated (toDescIdx < fromDescIdx)
    timelineThumbTo.textContent = 'B';
    timelineThumbTo.classList.add('is-diff-to');
    timelineThumbTo.title = `Target / After (B): ${desc[toDescIdx]?.label ?? ''} — drag vertically`;

    timelineThumbFrom.classList.remove('hidden');
    timelineThumbFrom.classList.add('is-diff-from');
    timelineThumbFrom.textContent = 'A';
    timelineThumbFrom.style.top = `${fromY}px`;
    timelineThumbFrom.setAttribute('aria-valuemin', '0');
    timelineThumbFrom.setAttribute('aria-valuemax', String(Math.max(0, centers.length - 1)));
    timelineThumbFrom.setAttribute('aria-valuenow', String(fromDescIdx));
    timelineThumbFrom.title = `Base / Before (A): ${desc[fromDescIdx]?.label ?? ''} — drag vertically`;

    timelineRangeBar.style.top = `${Math.min(toY, fromY)}px`;
    timelineRangeBar.style.height = `${Math.max(0, Math.abs(fromY - toY))}px`;
  } else {
    // Single View Mode: show a single clean blue scrubber handle so A & B never stack on the same position
    timelineThumbTo.textContent = '↕';
    timelineThumbTo.classList.remove('is-diff-to');
    timelineThumbTo.title = `Viewing ${desc[toDescIdx]?.label ?? ''} — drag vertically to scrub versions`;

    timelineThumbFrom.classList.add('hidden');
    timelineThumbFrom.classList.remove('is-diff-from');
    timelineRangeBar.style.top = `${toY}px`;
    timelineRangeBar.style.height = '0px';
  }

  tickButtons.forEach((btn, idx) => {
    btn.classList.toggle('active', !isDiffSel && idx === toDescIdx);
    btn.classList.toggle('endpoint-to', isDiffSel && idx === toDescIdx);
    btn.classList.toggle('endpoint-from', isDiffSel && idx === fromDescIdx);
    btn.classList.toggle('endpoint', isDiffSel && (idx === toDescIdx || idx === fromDescIdx));
    btn.classList.toggle('in-range', isDiffSel && idx > toDescIdx && idx < fromDescIdx);
  });
}

function scrollTimelineToTick(iterId: string): void {
  if (!timelineTrackScroll || !timelineTicksEl) return;
  const target = timelineTicksEl.querySelector<HTMLButtonElement>(
    `.timeline-tick[data-iteration-id="${CSS.escape ? CSS.escape(iterId) : iterId}"]`
  );
  if (!target) return;
  const viewTop = timelineTrackScroll.scrollTop;
  const viewBottom = viewTop + timelineTrackScroll.clientHeight;
  const targetTop = target.offsetTop;
  const targetBottom = targetTop + target.offsetHeight;
  if (targetTop < viewTop + 12) {
    timelineTrackScroll.scrollTop = Math.max(0, targetTop - 20);
  } else if (targetBottom > viewBottom - 12) {
    timelineTrackScroll.scrollTop = Math.max(0, targetBottom - timelineTrackScroll.clientHeight + 20);
  }
}

function getRestorableIteration(
  sel: TimelineSelection | null
): IterationSummary | null {
  if (isStandaloneMode || timelineIterations.length === 0) return null;
  if (!currentProjectId && !(currentFileUri && canWriteFile)) return null;
  const latest = getLatestTimelineIteration();
  if (!latest) return null;
  const { fromIdx, toIdx } = getNormalizedSelectionIndices(sel);
  const candidate = fromIdx !== toIdx ? timelineIterations[fromIdx] : timelineIterations[toIdx];
  if (!candidate || candidate.id === latest.id || candidate.status !== 'ok') {
    return null;
  }
  return candidate;
}

function renderHistoryDiffNotes(
  toIter: IterationSummary | undefined,
  fromIter: IterationSummary | undefined,
  isDiffSel: boolean
): void {
  if (!historyDiffNotes) return;
  historyDiffNotes.innerHTML = '';

  const rows: Array<{ badge: string; badgeClass: string; text: string }> = [];
  if (isDiffSel) {
    const toDesc = (toIter?.description ?? activeDiffToDescription ?? '').trim();
    const fromDesc = (fromIter?.description ?? activeDiffFromDescription ?? '').trim();
    if (toDesc) {
      rows.push({
        badge: `B · ${toIter?.label ?? activeDiffToLabel}`,
        badgeClass: 'history-note-badge-to',
        text: toDesc,
      });
    }
    if (fromDesc) {
      rows.push({
        badge: `A · ${fromIter?.label ?? activeDiffFromLabel}`,
        badgeClass: 'history-note-badge-from',
        text: fromDesc,
      });
    }
  } else {
    const singleDesc = (toIter?.description ?? '').trim();
    if (singleDesc && toIter) {
      rows.push({
        badge: toIter.label,
        badgeClass: 'history-note-badge-single',
        text: singleDesc,
      });
    }
  }

  if (rows.length === 0) {
    historyDiffNotes.classList.add('hidden');
    return;
  }

  for (const row of rows) {
    const rowEl = document.createElement('div');
    rowEl.className = 'history-note-row';

    const badgeEl = document.createElement('span');
    badgeEl.className = `history-note-badge ${row.badgeClass}`;
    badgeEl.textContent = row.badge;
    rowEl.appendChild(badgeEl);

    const textEl = document.createElement('span');
    textEl.className = 'history-note-text';
    textEl.textContent = row.text;
    rowEl.appendChild(textEl);

    historyDiffNotes.appendChild(rowEl);
  }
  historyDiffNotes.classList.remove('hidden');
}

function updateHistoryReadouts(
  desc: readonly IterationSummary[],
  toDescIdx: number,
  fromDescIdx: number
): void {
  const toIter = desc[toDescIdx];
  const fromIter = desc[fromDescIdx];
  const isDiffSel = Boolean(toIter && fromIter && toDescIdx < fromDescIdx);
  const diffableCount = countDiffableIterations(timelineIterations);

  if (historyCompareReadout) {
    historyCompareReadout.classList.toggle('hidden', !isDiffSel);
  }
  if (historySingleReadout) {
    historySingleReadout.classList.toggle('hidden', isDiffSel);
  }
  if (historyReadoutFrom && fromIter) {
    historyReadoutFrom.textContent = fromIter.label;
  }
  if (historyReadoutTo && toIter) {
    historyReadoutTo.textContent = toIter.label;
  }
  if (timelineRangeBadge && toIter) {
    timelineRangeBadge.textContent = isDiffSel && fromIter
      ? `${fromIter.label} → ${toIter.label}`
      : toIter.label;
  }
  if (btnTimelineCompareToggle) {
    btnTimelineCompareToggle.disabled = diffableCount < 2;
    btnTimelineCompareToggle.textContent = isDiffSel ? 'Single View' : 'Compare A → B';
    btnTimelineCompareToggle.title =
      diffableCount < 2
        ? 'Need at least 2 successful iterations to compare'
        : isDiffSel
          ? 'Switch back to viewing a single version'
          : 'Compare two distinct versions side-by-side (A ≠ B)';
  }
  if (historyFooterHint) {
    historyFooterHint.textContent = isDiffSel
      ? 'Drag A / B handles to compare'
      : diffableCount >= 2
        ? 'Click a version or Compare A → B'
        : 'Render or iterate to build history';
  }
  renderHistoryDiffNotes(toIter, fromIter, isDiffSel);
}

function renderTimelineBar(scrollToActive = false): void {
  const totalCount = timelineIterations.length;
  if (historyCountBadge) {
    historyCountBadge.textContent = String(totalCount);
    historyCountBadge.classList.toggle('hidden', totalCount === 0);
  }
  if (historyEntrypointTag) {
    const showTag = historyLoadedViaFileOpen && totalCount > 0;
    historyEntrypointTag.classList.toggle('hidden', !showTag);
    if (showTag) {
      historyEntrypointTag.textContent = 'Loaded on open';
    }
  }

  if (!timelineTicksEl) {
    updateHistoricalCustomizerGuard();
    updateExportStlButtonState();
    return;
  }

  if (totalCount === 0) {
    if (timelineEmpty) timelineEmpty.classList.remove('hidden');
    if (timelineTrack) timelineTrack.classList.add('hidden');
    if (timelineFollowPill) timelineFollowPill.classList.add('hidden');
    if (btnTimelineRestore) btnTimelineRestore.classList.add('hidden');
    if (btnTimelineClear) btnTimelineClear.classList.add('hidden');
    if (btnHistoryStepOlder) btnHistoryStepOlder.disabled = true;
    if (btnHistoryStepNewer) btnHistoryStepNewer.disabled = true;
    if (btnTimelineCompareToggle) {
      btnTimelineCompareToggle.disabled = true;
      btnTimelineCompareToggle.textContent = 'Compare A → B';
    }
    if (historyCompareReadout) historyCompareReadout.classList.add('hidden');
    if (historySingleReadout) historySingleReadout.classList.remove('hidden');
    if (historyDiffNotes) {
      historyDiffNotes.innerHTML = '';
      historyDiffNotes.classList.add('hidden');
    }
    if (timelineRangeBadge) timelineRangeBadge.textContent = '—';
    if (historyFooterHint) historyFooterHint.textContent = 'No versions tracked yet';
    timelineTicksEl.innerHTML = '';
    positionTimelineThumbsAndRange();
    updateHistoricalCustomizerGuard();
    updateExportStlButtonState();
    return;
  }

  if (timelineEmpty) timelineEmpty.classList.add('hidden');
  if (timelineTrack) timelineTrack.classList.remove('hidden');

  const desc = getDisplayDescendingIterations();
  const effectiveSel = timelineDragSelection ?? timelineSelection;
  const { toDescIdx, fromDescIdx } = getSelectionDescIndices(effectiveSel, desc);
  const toIter = desc[toDescIdx];
  const isDiffSel = toDescIdx < fromDescIdx;

  updateHistoryReadouts(desc, toDescIdx, fromDescIdx);

  if (btnHistoryStepNewer) {
    btnHistoryStepNewer.disabled = findNextDiffableDescIndex(desc, toDescIdx, -1) === -1;
  }
  if (btnHistoryStepOlder) {
    btnHistoryStepOlder.disabled = findNextDiffableDescIndex(desc, toDescIdx, 1) === -1;
  }

  if (timelineFollowPill) {
    const pendingIter = pendingNewIterationId
      ? timelineIterations.find((it) => it.id === pendingNewIterationId)
      : null;
    timelineFollowPill.classList.toggle('hidden', !pendingIter);
    if (pendingIter) {
      timelineFollowPill.textContent = `New ${pendingIter.label} →`;
    }
  }

  if (btnTimelineRestore) {
    const restorable = getRestorableIteration(effectiveSel);
    btnTimelineRestore.classList.toggle('hidden', !restorable && !isCheckingOutIteration);
    if (isCheckingOutIteration) {
      updateCheckoutRestoreButtonState();
    } else if (!restorable || restoreDriftPendingIterId !== restorable.id) {
      restoreDriftPendingIterId = null;
      btnTimelineRestore.disabled = false;
      btnTimelineRestore.classList.remove('checking-out');
      btnTimelineRestore.removeAttribute('aria-busy');
      if (restorable) {
        btnTimelineRestore.textContent = `Restore ${restorable.label}`;
        btnTimelineRestore.title = `Checkout ${currentDisplayName} and its dependencies to ${restorable.label}`;
      }
    }
  }

  if (btnTimelineClear) {
    const showClear = timelineIsInline && !isStandaloneMode && totalCount > 0;
    btnTimelineClear.classList.toggle('hidden', !showClear);
  }

  const pinCounts = summarizePinCountsByIteration(spatialPins);
  const nowMs = Date.now();
  timelineTicksEl.innerHTML = '';

  for (let descIdx = 0; descIdx < desc.length; descIdx++) {
    const iter = desc[descIdx];
    const olderDiffableIdx = findNextDiffableDescIndex(desc, descIdx, 1);
    const prevDiffable = olderDiffableIdx !== -1 ? desc[olderDiffableIdx] : undefined;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'timeline-tick';
    if (iter.trigger === 'git_head') btn.classList.add('timeline-tick-head');
    if (iter.status === 'error') btn.classList.add('timeline-tick-error');
    btn.dataset.iterationId = iter.id;
    btn.dataset.status = iter.status;
    btn.dataset.trigger = iter.trigger;
    btn.dataset.descIdx = String(descIdx);
    const descSuffix = iter.description ? `\n${iter.description}` : '';
    btn.title =
      iter.status === 'error'
        ? `${iter.label} — Failed render: ${iter.errorSummary || 'Syntax/geometry error'} (click to inspect logs)${descSuffix}`
        : `${iter.label} (${formatIterationTriggerBadge(iter.trigger)})${iter.triangleCount !== undefined ? ` · ${iter.triangleCount.toLocaleString()} tris` : ''}${descSuffix}`;

    const topRow = document.createElement('div');
    topRow.className = 'timeline-tick-top';

    const topLeft = document.createElement('span');
    topLeft.className = 'timeline-tick-top-left';

    const lbl = document.createElement('span');
    lbl.className = 'timeline-tick-label';
    lbl.textContent = iter.label;
    topLeft.appendChild(lbl);

    const trig = document.createElement('span');
    trig.className = 'timeline-tick-trigger';
    trig.textContent = iter.status === 'error' ? 'Error' : formatIterationTriggerBadge(iter.trigger);
    topLeft.appendChild(trig);

    topRow.appendChild(topLeft);

    const timeEl = document.createElement('span');
    timeEl.className = 'timeline-tick-time';
    timeEl.textContent =
      iter.trigger === 'git_head' ? 'Git' : formatRelativeTimestamp(iter.timestamp, nowMs);
    topRow.appendChild(timeEl);
    btn.appendChild(topRow);

    if (iter.description) {
      const descEl = document.createElement('div');
      descEl.className = 'timeline-tick-desc';
      descEl.textContent = iter.description;
      btn.appendChild(descEl);
    }

    const bottomRow = document.createElement('div');
    bottomRow.className = 'timeline-tick-bottom';

    const metaRow = document.createElement('span');
    metaRow.className = 'timeline-tick-meta';

    const deltaEl = document.createElement('span');
    deltaEl.className = 'timeline-tick-delta';
    deltaEl.textContent =
      iter.status === 'error' && iter.errorSummary
        ? iter.errorSummary.slice(0, 32)
        : formatIterationCardDelta(iter, prevDiffable);
    metaRow.appendChild(deltaEl);

    const pinCount = pinCounts[iter.id] ?? 0;
    if (pinCount > 0) {
      const pinDot = document.createElement('span');
      pinDot.className = 'timeline-tick-pin-dot';
      pinDot.textContent = `📍 ${pinCount}`;
      pinDot.title = `${pinCount} spatial pin${pinCount === 1 ? '' : 's'} on ${iter.label}`;
      metaRow.appendChild(pinDot);
    }

    bottomRow.appendChild(metaRow);

    let roleText = '';
    let roleCls = '';
    if (!isDiffSel && descIdx === toDescIdx) {
      roleText = 'Viewing';
      roleCls = 'timeline-tick-role-single';
    } else if (isDiffSel && descIdx === toDescIdx) {
      roleText = 'Target (B)';
      roleCls = 'timeline-tick-role-to';
    } else if (isDiffSel && descIdx === fromDescIdx) {
      roleText = 'Base (A)';
      roleCls = 'timeline-tick-role-from';
    }
    if (roleText) {
      const roleEl = document.createElement('span');
      roleEl.className = `timeline-tick-role ${roleCls}`;
      roleEl.textContent = roleText;
      bottomRow.appendChild(roleEl);
    }

    btn.appendChild(bottomRow);

    btn.addEventListener('click', () => {
      pendingNewIterationId = null;
      restoreDriftPendingIterId = null;
      timelineSelection = { fromId: iter.id, toId: iter.id };
      renderTimelineBar(false);
      void loadIterationById(iter.id, true);
    });

    timelineTicksEl.appendChild(btn);
  }

  positionTimelineThumbsAndRange();
  syncSplitWipeUi();
  updateHistoricalCustomizerGuard();
  updateExportStlButtonState();
  if (scrollToActive && toIter) {
    scrollTimelineToTick(toIter.id);
  }
}

function findClosestCardDescIndex(clientY: number, onlyDiffable: boolean): number {
  if (!timelineTicksEl) return -1;
  const desc = getDisplayDescendingIterations();
  const tickButtons = Array.from(timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick'));
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < tickButtons.length && i < desc.length; i++) {
    if (onlyDiffable && !isDiffableIteration(desc[i])) continue;
    const rect = tickButtons[i].getBoundingClientRect();
    const cy = rect.top + rect.height / 2;
    const dist = Math.abs(clientY - cy);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function previewInstantDragOverlay(fromId: string, toId: string): void {
  if (fromId === toId) {
    const cached = getCachedViewerMesh(toId);
    const iter = timelineIterations.find((it) => it.id === toId);
    if (!cached || !iter) return;
    if (cached.mode === '3d') {
      try {
        const mesh = parseOffMesh(cached.dataText);
        exitDiffMode(false);
        currentMode = '3d';
        viewer2dEl.classList.add('hidden');
        canvas3d.classList.remove('hidden');
        currentBounds = mesh.bounds;
        currentTriangleCount = mesh.triangleCount;
        activeIterationId = iter.id;
        activeSingleDescription = iter.description ?? null;
        renderer3d.setMesh(mesh, true);
        hudFile.textContent = `${currentDisplayName} (${iter.label})`;
        updateHudChangeDescription();
      } catch {
        // Ignore parse issues during drag scrub
      }
    }
    return;
  }

  const fromCached = getCachedViewerMesh(fromId);
  const toCached = getCachedViewerMesh(toId);
  const fromIter = timelineIterations.find((it) => it.id === fromId);
  const toIter = timelineIterations.find((it) => it.id === toId);
  if (!fromCached || !toCached || !fromIter || !toIter) return;
  if (fromCached.mode !== toCached.mode) return;

  const rangeLabel = `${fromIter.label}→${toIter.label}`;
  activeDiffFromLabel = fromIter.label;
  activeDiffToLabel = toIter.label;
  activeDiffFromDescription = fromIter.description ?? null;
  activeDiffToDescription = toIter.description ?? null;
  if (fromCached.mode === '3d') {
    try {
      const headMesh = parseOffMesh(fromCached.dataText);
      const currentMesh = parseOffMesh(toCached.dataText);
      const surfaceDiff = computeTriangleSetMeshDiff(headMesh, currentMesh);
      const useSurfaceDiff = Boolean(surfaceDiff && surfaceDiff.unchangedTriangles > 0);
      const stats = computeThreeWayDiffStats({
        currentMesh,
        headMesh,
        computationMode: 'overlay',
      });
      currentMode = '3d';
      viewer2dEl.classList.add('hidden');
      canvas3d.classList.remove('hidden');
      activeDiffStats = stats;
      activeDiffComputationMode = 'overlay';
      activeDiffSurfaceCounts = useSurfaceDiff && surfaceDiff
        ? {
            unchangedTriangles: surfaceDiff.unchangedTriangles,
            addedTriangles: surfaceDiff.addedTriangles,
            removedTriangles: surfaceDiff.removedTriangles,
          }
        : null;
      activeDiffRef = fromIter.label;
      activeDiffRangeLabel = rangeLabel;
      activeIterationId = toIter.id;
      currentBounds = stats.combinedBounds;
      currentTriangleCount = currentMesh.triangleCount;
      hudFile.textContent = `${currentDisplayName} (${rangeLabel})`;
      diffRefLabel.textContent = 'Removed';
      hudDiff.classList.remove('hidden');
      if (useSurfaceDiff && surfaceDiff) {
        renderer3d.setThreeWayDiffMeshes(
          surfaceDiff.unchangedMesh,
          surfaceDiff.addedMesh,
          surfaceDiff.removedMesh,
          currentMesh,
          headMesh,
          true,
          undefined,
          activeDiffMode
        );
      } else {
        renderer3d.setDiffMeshes(currentMesh, headMesh, true, activeDiffMode);
      }
      renderer3d.setDiffLayerVisibility(diffLayerVisibility);
      hudStats.textContent = activeDiffSurfaceCounts
        ? formatSurfaceDiffHudStats(stats, activeDiffSurfaceCounts, activeDiffMode, rangeLabel)
        : formatThreeWayDiffHudStats(stats, activeDiffMode, rangeLabel);
      syncSplitWipeUi();
    } catch {
      // Ignore parse issues during drag scrub
    }
  } else {
    try {
      currentMode = '2d';
      canvas3d.classList.add('hidden');
      viewer2dEl.classList.remove('hidden');
      activeDiffComputationMode = 'overlay';
      activeDiffSurfaceCounts = null;
      activeDiffRef = fromIter.label;
      activeDiffRangeLabel = rangeLabel;
      activeIterationId = toIter.id;
      hudFile.textContent = `${currentDisplayName} (${rangeLabel})`;
      diffRefLabel.textContent = 'Removed';
      hudDiff.classList.remove('hidden');
      viewer2d.setDiffSvgs(
        '',
        toCached.dataText,
        fromCached.dataText,
        diffLayerVisibility,
        true,
        fromCached.dataText,
        toCached.dataText
      );
      hudStats.textContent = `2D Diff ${rangeLabel} (Overlay preview)`;
      syncSplitWipeUi();
    } catch {
      // Ignore parse issues during drag scrub
    }
  }
}

function commitTimelineSelection(sel: TimelineSelection): void {
  const { fromIdx, toIdx } = getNormalizedSelectionIndices(sel);
  const fromIter = timelineIterations[fromIdx];
  const toIter = timelineIterations[toIdx];
  if (!fromIter || !toIter) return;

  timelineSelection = { fromId: fromIter.id, toId: toIter.id };
  pendingNewIterationId = null;
  restoreDriftPendingIterId = null;
  renderTimelineBar(false);

  if (fromIter.id === toIter.id) {
    void loadIterationById(toIter.id, true);
    return;
  }
  if (!canDiffIterationPair(fromIter, toIter)) {
    timelineSelection = { fromId: toIter.id, toId: toIter.id };
    renderTimelineBar(false);
    void loadIterationById(toIter.id, true);
    return;
  }
  void loadIterationDiff(fromIter.id, toIter.id, 'csg3', true);
}

async function loadIterationById(iterId: string, preserveCamera: boolean): Promise<void> {
  const iter = timelineIterations.find((it) => it.id === iterId);
  if (!iter) return;

  if (isStandaloneMode) {
    const entry = standaloneTimelineMap.get(iterId);
    if (!entry) return;
    activeIterationId = entry.id;
    activeDiffRangeLabel = null;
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
      exitDiffMode(false);
      activeSingleDescription = entry.description ?? null;
      renderConsoleLogs(entry.logs ?? [], entry.errorSummary || 'Render failed');
      hudFile.textContent = `${currentDisplayName} (${entry.label} · Error)`;
      hudStats.textContent = `Error (${entry.label})`;
      updateHudChangeDescription();
      customizerSchemaKey = '';
      renderCustomizerUI(
        entryParams,
        entryOverrides,
        entryMissingMeta ? undefined : buildPreviousIterationDiffContext(entry.id),
        { missingMetadata: entryMissingMeta, versionLabel: entry.label }
      );
      showEmptyState(`Failed Iteration (${entry.label})`, entry.errorSummary || 'OpenSCAD render failed.');
      rebuildPinMarkers();
      updateHistoricalCustomizerGuard();
      return;
    }
    if (entry.dataText) {
      applyRenderResult(
        {
          ok: true,
          mode: entry.mode,
          format: entry.mode === '2d' ? 'svg' : 'off',
          displayName: entry.displayName || currentDisplayName,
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
          modelKey: currentModelKey ?? undefined,
        },
        preserveCamera,
        false
      );
    }
    return;
  }

  if (!currentModelKey) return;
  const cachedPayload = getCachedViewerIterationPayload(currentModelKey, iterId, iter.depsSha256);
  if (cachedPayload) {
    renderGeneration++;
    setSpinner(false);
    setCheckoutProgressBanner(false, undefined, undefined, false);
    activeIterationId = iterId;
    activeDiffRangeLabel = null;
    applyRenderResult(cachedPayload, preserveCamera, false);
    return;
  }

  const gen = ++renderGeneration;
  const reqKey = `iter_${gen}`;
  activeRequestKey = reqKey;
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
        modelKey: currentModelKey,
        iterationId: iterId,
        projectId: currentProjectId ?? undefined,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('timeline'),
      },
    });
    if (gen !== renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      cacheViewerIterationPayload(currentModelKey, iterId, iter.depsSha256, sc);
      activeIterationId = iterId;
      activeDiffRangeLabel = null;
      applyRenderResult(sc, preserveCamera, false);
    } else {
      setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    setCheckoutProgressBanner(false, undefined, undefined, false);
    activeIterationId = iterId;
    activeDiffRangeLabel = null;
    customizerSchemaKey = '';
    renderCustomizerUI([], {}, undefined, { missingMetadata: true, versionLabel: iter.label });
    showEmptyState('Iteration Load Error', err instanceof Error ? err.message : String(err));
  }
}

async function loadIterationDiff(
  fromId: string,
  toId: string,
  requestedMode: DiffComputationMode,
  preserveCamera: boolean
): Promise<void> {
  const fromIter = timelineIterations.find((it) => it.id === fromId);
  const toIter = timelineIterations.find((it) => it.id === toId);
  if (!fromIter || !toIter || !canDiffIterationPair(fromIter, toIter)) {
    return;
  }

  // Instant 0 ms overlay preview if both operands are already cached client-side
  previewInstantDragOverlay(fromId, toId);

  if (isStandaloneMode) {
    const fromEntry = standaloneTimelineMap.get(fromId);
    const toEntry = standaloneTimelineMap.get(toId);
    const toParams =
      toEntry?.parameters ??
      (typeof toEntry?.sourceCode === 'string' ? parseCustomizerParameters(toEntry.sourceCode) : []);
    const fromParams =
      fromEntry?.parameters ??
      (typeof fromEntry?.sourceCode === 'string' ? parseCustomizerParameters(fromEntry.sourceCode) : undefined);
    customizerSchemaKey = '';
    renderCustomizerUI(toParams, toEntry?.overrides ?? {}, {
      fromLabel: fromIter.label,
      toLabel: toIter.label,
      fromParameters: fromParams,
      fromOverrides: fromEntry?.overrides,
      fromParameterState: fromEntry?.parameterState ?? fromIter.parameterState,
    });
    renderTimelineBar(false);
    rebuildPinMarkers();
    updateHistoricalCustomizerGuard();
    return;
  }

  if (!currentModelKey) return;
  const cachedDiff = getCachedViewerDiffPayload(
    currentModelKey,
    fromId,
    fromIter.depsSha256,
    toId,
    toIter.depsSha256,
    requestedMode
  );
  if (cachedDiff) {
    renderGeneration++;
    setSpinner(false);
    setCheckoutProgressBanner(false, undefined, undefined, false);
    applyRenderResult(cachedDiff, preserveCamera, false);
    return;
  }

  const gen = ++renderGeneration;
  const reqKey = `iterdiff_${gen}`;
  activeRequestKey = reqKey;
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
        modelKey: currentModelKey,
        fromIterationId: fromId,
        toIterationId: toId,
        mode: requestedMode,
        projectId: currentProjectId ?? undefined,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('diff'),
      },
    });
    if (gen !== renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      if (sc.ok && sc.mode) {
        if (typeof sc.headDataText === 'string') {
          cacheViewerMesh(currentModelKey, fromId, sc.mode, sc.headDataText);
        }
        if (typeof sc.dataText === 'string') {
          cacheViewerMesh(currentModelKey, toId, sc.mode, sc.dataText);
        }
      }
      cacheViewerDiffPayload(
        currentModelKey,
        fromId,
        fromIter.depsSha256,
        toId,
        toIter.depsSha256,
        requestedMode,
        sc
      );
      applyRenderResult(sc, preserveCamera, false);
    } else {
      setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    setCheckoutProgressBanner(false, undefined, undefined, false);
    showEmptyState('Diff Error', err instanceof Error ? err.message : String(err));
  }
}

function updateCheckoutRestoreButtonState(): void {
  if (!btnTimelineRestore) return;
  btnTimelineRestore.disabled = isCheckingOutIteration;
  btnTimelineRestore.classList.toggle('checking-out', isCheckingOutIteration);
  btnTimelineRestore.setAttribute('aria-busy', String(isCheckingOutIteration));
  if (isCheckingOutIteration) {
    btnTimelineRestore.textContent = '';
    const spin = document.createElement('span');
    spin.className = 'btn-inline-spinner';
    spin.setAttribute('aria-hidden', 'true');
    btnTimelineRestore.append(spin, document.createTextNode('Checking out…'));
    btnTimelineRestore.title = `Checking out ${checkoutTargetLabel ?? 'selected version'} and its dependencies in background…`;
  }
}

function setCheckoutProgressBanner(
  active: boolean,
  label?: string,
  message?: string,
  lockRestoreButton = true
): void {
  if (lockRestoreButton) {
    isCheckingOutIteration = active;
  }
  checkoutTargetLabel = active ? (label ?? checkoutTargetLabel) : null;
  const displayLabel = label ?? checkoutTargetLabel ?? 'version';
  const bannerMsg =
    message || `Checking out ${displayLabel} and its dependencies in background…`;
  const pillMsg = message || `Checking out ${displayLabel}…`;

  if (historyCheckoutBanner) {
    historyCheckoutBanner.classList.toggle('hidden', !active);
  }
  if (historyCheckoutText && active) {
    historyCheckoutText.textContent = bannerMsg;
  }
  if (hudCheckoutPill) {
    hudCheckoutPill.classList.toggle('hidden', !active);
  }
  if (hudCheckoutText && active) {
    hudCheckoutText.textContent = pillMsg;
  }
  if (lockRestoreButton) {
    if (active) {
      updateCheckoutRestoreButtonState();
    } else if (btnTimelineRestore) {
      btnTimelineRestore.disabled = false;
      btnTimelineRestore.classList.remove('checking-out');
      btnTimelineRestore.removeAttribute('aria-busy');
      const restorable = getRestorableIteration(timelineSelection);
      if (restorable && restoreDriftPendingIterId !== restorable.id) {
        btnTimelineRestore.textContent = `Restore ${restorable.label}`;
        btnTimelineRestore.title = `Checkout ${currentDisplayName} and its dependencies to ${restorable.label}`;
      }
    }
  }
}

async function handleRestoreSelectedIteration(): Promise<void> {
  if (isStandaloneMode || !currentModelKey || isCheckingOutIteration) return;
  const iter = getRestorableIteration(timelineSelection);
  if (!iter) return;
  const iterId = iter.id;
  const restoreDesc = normalizeIterationDescription(
    iter.description ? `Restored ${iter.label}: ${iter.description}` : `Restored from ${iter.label}`
  );

  // Direct .scad file open (view_scad_file): fetch historical source & write via host resource write
  // Runs completely non-blocking without covering the 3D viewport with #spinner.
  if (!currentProjectId && currentFileUri && canWriteFile) {
    const gen = ++renderGeneration;
    setCheckoutProgressBanner(true, iter.label, `Checking out ${iter.label} in background…`);
    try {
      const iterRes = await rpcRequest('tools/call', {
        name: 'render_scad',
        arguments: {
          action: 'get_iteration',
          modelKey: currentModelKey,
          iterationId: iterId,
        },
      });
      if (gen !== renderGeneration) return;
      const iterSc = iterRes.structuredContent as RenderPayload | undefined;
      if (!iterSc?.ok || typeof iterSc.sourceCode !== 'string') {
        renderConsoleLogs([], `Checkout failed: could not load source for ${iter.label}.`);
        return;
      }
      await rpcRequest('com.google.antigravity/resources/write', {
        uri: currentFileUri,
        text: iterSc.sourceCode,
      });
      if (gen !== renderGeneration) return;
      currentSourceCode = iterSc.sourceCode;
      customizerOverrides = { ...(iterSc.overrides ?? {}) };
      liveCustomizerOverrides = { ...customizerOverrides };
      customizerSchemaKey = '';
      renderConsoleLogs([
        { severity: 'info', message: `Checked out ${currentDisplayName} to ${iter.label}.` },
      ]);
      setCheckoutProgressBanner(true, iter.label, `Re-rendering checked-out ${iter.label}…`);
      await requestServerRender(true, 'manual', restoreDesc, true);
    } catch (err) {
      if (gen !== renderGeneration) return;
      renderConsoleLogs([], `Checkout failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCheckoutProgressBanner(false);
    }
    return;
  }

  const force = restoreDriftPendingIterId === iterId;
  const gen = ++renderGeneration;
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
        modelKey: currentModelKey,
        iterationId: iterId,
        projectId: currentProjectId ?? undefined,
        expectedCurrentDepsSha256: latestRecordedDepsSha256 ?? undefined,
        force,
      },
    });
    if (gen !== renderGeneration) return;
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
      restoreDriftPendingIterId = iterId;
      if (btnTimelineRestore) {
        btnTimelineRestore.textContent = `Confirm Restore ${iter.label}?`;
        btnTimelineRestore.title =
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

    restoreDriftPendingIterId = null;
    if (sc?.restored) {
      if (typeof sc.sourceCode === 'string') {
        currentSourceCode = sc.sourceCode;
      }
      customizerOverrides = { ...(sc.overrides ?? {}) };
      liveCustomizerOverrides = { ...customizerOverrides };
      customizerSchemaKey = '';
      const fileCount = sc.restoredFileCount ?? sc.restoredFiles?.length ?? 1;
      const doneMsg =
        sc.message ||
        (fileCount > 1
          ? `Checked out ${currentDisplayName} to ${iter.label} (${fileCount} files).`
          : `Checked out ${currentDisplayName} to ${iter.label}.`);
      renderConsoleLogs([{ severity: 'info', message: doneMsg }]);
      setCheckoutProgressBanner(
        true,
        iter.label,
        `Re-rendering checked-out ${iter.label}${fileCount > 1 ? ` (${fileCount} files)` : ''}…`
      );
      await requestServerRender(true, 'manual', restoreDesc, true);
    } else if (sc?.message) {
      renderConsoleLogs([], sc.message);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    renderConsoleLogs([], `Checkout failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    setCheckoutProgressBanner(false);
  }
}

async function handleClearInlineTimeline(): Promise<void> {
  if (isStandaloneMode || !currentModelKey) return;
  try {
    await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'clear_iterations',
        modelKey: currentModelKey,
        projectId: currentProjectId ?? undefined,
      },
    });
    timelineIterations = [];
    timelineSelection = null;
    pendingNewIterationId = null;
    activeIterationId = null;
    activeDiffRangeLabel = null;
    activeSingleDescription = null;
    clearViewerRevisionCaches();
    clearAllPins(false);
    exitDiffMode(true);
    renderTimelineBar(false);
  } catch (err) {
    renderConsoleLogs([], `Clear timeline failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const migratingHistoryModelKeys = new Set<string>();
let activeMigrationModelKey: string | null = null;

function setHistoryMigrationBanner(active: boolean, legacyCount?: number): void {
  const msg =
    legacyCount && legacyCount > 0
      ? `Converting history metadata (${legacyCount} legacy version${legacyCount === 1 ? '' : 's'}) in background…`
      : 'Converting history metadata in background…';
  if (historyMigrationText) {
    historyMigrationText.textContent = msg;
  }
  if (customizerMigrationText) {
    customizerMigrationText.textContent = msg;
  }
  historyMigrationBanner?.classList.toggle('hidden', !active);
  customizerMigrationBanner?.classList.toggle('hidden', !active);
}

function maybeStartBackgroundHistoryMigration(
  modelKey: string | null | undefined,
  needsMigration: boolean | undefined,
  legacyCount: number | undefined
): void {
  if (isStandaloneMode || !modelKey || !needsMigration) {
    if (!modelKey || activeMigrationModelKey !== modelKey) {
      if (!activeMigrationModelKey) {
        setHistoryMigrationBanner(false);
      }
    }
    return;
  }
  if (migratingHistoryModelKeys.has(modelKey)) {
    if (currentModelKey === modelKey) {
      setHistoryMigrationBanner(true, legacyCount);
    }
    return;
  }

  migratingHistoryModelKeys.add(modelKey);
  activeMigrationModelKey = modelKey;
  setHistoryMigrationBanner(true, legacyCount);

  void (async () => {
    try {
      const res = await rpcRequest('tools/call', {
        name: 'render_scad',
        arguments: {
          action: 'migrate_history_metadata',
          modelKey,
          projectId: currentProjectId ?? undefined,
          displayName: currentDisplayName,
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
      if (currentModelKey === modelKey && sc?.ok && Array.isArray(sc.iterations)) {
        timelineIterations = sc.iterations;
        timelineHasGitHead = Boolean(sc.hasGitHead);
        if (typeof sc.isInline === 'boolean') timelineIsInline = sc.isInline;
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
        if (isViewingHistoricalIteration() && lastCustomizerRenderArgs) {
          const activeSummary = getActiveIterationSummary();
          const refreshedDiffCtx = activeDiffRangeLabel
            ? lastCustomizerRenderArgs.diffCtx
            : buildPreviousIterationDiffContext(activeIterationId);
          customizerSchemaKey = '';
          renderCustomizerUI(
            lastCustomizerRenderArgs.parameters,
            lastCustomizerRenderArgs.activeOverrides,
            refreshedDiffCtx,
            {
              ...lastCustomizerRenderArgs.options,
              missingMetadata: Boolean(
                lastCustomizerRenderArgs.options?.missingMetadata ||
                  activeSummary?.parameterMetadataMissing
              ),
            }
          );
        }
      }
    } catch {
      // Non-fatal: keep existing timeline intact
    } finally {
      migratingHistoryModelKeys.delete(modelKey);
      if (activeMigrationModelKey === modelKey) {
        activeMigrationModelKey = null;
        setHistoryMigrationBanner(false);
      }
    }
  })();
}

async function refreshTimelineListFromServer(): Promise<void> {
  if (isStandaloneMode || !currentModelKey) return;
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'list_iterations',
        modelKey: currentModelKey,
        projectId: currentProjectId ?? undefined,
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
      timelineIterations = sc.iterations;
      timelineHasGitHead = Boolean(sc.hasGitHead);
      if (typeof sc.isInline === 'boolean') timelineIsInline = sc.isInline;
      if (spatialPins.length === 0 && Array.isArray(sc.persistedPins) && sc.persistedPins.length > 0) {
        hydratePersistedPins(sc.persistedPins);
      }
      renderTimelineBar(false);
      maybeStartBackgroundHistoryMigration(
        sc.modelKey ?? currentModelKey,
        sc.needsParameterMigration,
        sc.legacyMigrationCount
      );
    }
  } catch {
    // Non-fatal
  }
}

async function hydrateHistoryForOpenedFile(
  displayName: string,
  sourceCode: string,
  expectedFileUri: string
): Promise<void> {
  if (isStandaloneMode) return;
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'list_iterations',
        displayName,
        code: sourceCode,
      },
    });
    if (currentFileUri !== expectedFileUri || currentProjectId !== null) return;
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
        currentModelKey = sc.modelKey;
      }
      timelineIterations = sc.iterations;
      timelineHasGitHead = Boolean(sc.hasGitHead);
      timelineIsInline = Boolean(sc.isInline);
      historyLoadedViaFileOpen = true;
      const latest = getLatestTimelineIteration();
      if (latest) {
        timelineSelection = { fromId: latest.id, toId: latest.id };
        activeIterationId = latest.id;
        if (latest.depsSha256) {
          latestRecordedDepsSha256 = latest.depsSha256;
        }
      }
      if (spatialPins.length === 0 && Array.isArray(sc.persistedPins) && sc.persistedPins.length > 0) {
        hydratePersistedPins(sc.persistedPins);
      }
      renderTimelineBar(true);
      if (!historyDrawerUserToggled && !historyDrawerOpen) {
        setHistoryDrawerOpen(true, false);
      }
      maybeStartBackgroundHistoryMigration(
        currentModelKey,
        sc.needsParameterMigration,
        sc.legacyMigrationCount
      );
    } else {
      historyLoadedViaFileOpen = false;
      renderTimelineBar(false);
    }
  } catch {
    // Non-fatal if persisted history lookup fails
  }
}

function maybeAutoOpenHistoryDrawer(isDiffPayload: boolean): void {
  if (historyDrawerUserToggled || historyDrawerOpen) return;
  if (timelineIterations.length >= 2 || (isDiffPayload && timelineIterations.length > 0)) {
    setHistoryDrawerOpen(true, false);
  }
}

function syncTimelineFromPayload(
  payload: RenderPayload,
  isExternalToolResult: boolean
): { skipViewportOverwrite: boolean; slideDiffTo?: TimelineSelection; switchedModel: boolean } {
  const tl = payload.timeline;
  const standaloneRaw = tl?.standaloneEntries ?? payload.standaloneTimeline;
  if (isStandaloneMode && Array.isArray(standaloneRaw) && standaloneRaw.length > 0) {
    standaloneTimelineMap.clear();
    for (const entry of standaloneRaw.slice(0, STANDALONE_MAX_ITERATIONS)) {
      standaloneTimelineMap.set(entry.id, entry);
    }
  }

  const nextModelKey = tl?.modelKey ?? payload.modelKey ?? null;
  const switchedModel = Boolean(currentModelKey && nextModelKey && nextModelKey !== currentModelKey);
  if (switchedModel) {
    clearViewerRevisionCaches();
    timelineIterations = [];
    timelineSelection = null;
    pendingNewIterationId = null;
    activeIterationId = null;
    activeDiffRangeLabel = null;
    restoreDriftPendingIterId = null;
    historyLoadedViaFileOpen = false;
    customizerUserDismissedWhileHistorical = false;
    clearAllPins(false);
    clearAllKeptMeasurements();
  }
  if (nextModelKey) {
    currentModelKey = nextModelKey;
  }

  if (!tl || !Array.isArray(tl.iterations)) {
    if (payload.iterationId) {
      activeIterationId = payload.iterationId;
    }
    if (!isStandaloneMode && currentModelKey && (switchedModel || timelineIterations.length === 0)) {
      void refreshTimelineListFromServer();
    }
    return { skipViewportOverwrite: false, switchedModel };
  }

  const prevIterations = timelineIterations;
  timelineIterations = tl.iterations;
  timelineHasGitHead = Boolean(tl.hasGitHead);
  timelineIsInline = Boolean(tl.isInline);
  if (isExternalToolResult) {
    historyLoadedViaFileOpen = false;
  }

  if (tl.needsParameterMigration) {
    if (!historyDrawerUserToggled && !historyDrawerOpen) {
      setHistoryDrawerOpen(true, false);
    }
    maybeStartBackgroundHistoryMigration(
      currentModelKey,
      tl.needsParameterMigration,
      tl.legacyMigrationCount
    );
  } else if (activeMigrationModelKey !== currentModelKey) {
    setHistoryMigrationBanner(false);
  }

  const latestIter = getLatestTimelineIteration();
  if (latestIter?.depsSha256) {
    latestRecordedDepsSha256 = latestIter.depsSha256;
  }

  if (
    (switchedModel || (prevIterations.length === 0 && spatialPins.length === 0)) &&
    Array.isArray(tl.persistedPins) &&
    tl.persistedPins.length > 0
  ) {
    hydratePersistedPins(tl.persistedPins);
  }

  if (payload.isDiff && payload.fromIterationId && payload.toIterationId) {
    timelineSelection = { fromId: payload.fromIterationId, toId: payload.toIterationId };
    activeIterationId = payload.toIterationId;
    pendingNewIterationId = null;
    renderTimelineBar(false);
    maybeAutoOpenHistoryDrawer(true);
    return { skipViewportOverwrite: false, switchedModel };
  }

  const incomingId =
    payload.iterationId ?? tl.activeIterationId ?? latestIter?.id ?? '';

  if (payload.dataText && incomingId && payload.ok) {
    cacheViewerMesh(currentModelKey, incomingId, payload.mode === '2d' ? '2d' : '3d', payload.dataText);
  }

  if (isExternalToolResult && !payload.isDiff && timelineIterations.length > 0 && incomingId) {
    const follow = resolveNextTimelineSelection(
      timelineSelection,
      prevIterations,
      timelineIterations,
      incomingId
    );
    timelineSelection = follow.selection;
    pendingNewIterationId = follow.pendingNewId ?? null;

    if (follow.action === 'stay_notify') {
      renderTimelineBar(false);
      maybeAutoOpenHistoryDrawer(false);
      return { skipViewportOverwrite: true, switchedModel };
    }
    if (follow.action === 'slide_diff') {
      activeIterationId = follow.selection.toId;
      renderTimelineBar(true);
      maybeAutoOpenHistoryDrawer(true);
      return { skipViewportOverwrite: true, slideDiffTo: follow.selection, switchedModel };
    }
    // follow_single or init
    activeIterationId = follow.selection.toId;
    renderTimelineBar(true);
    maybeAutoOpenHistoryDrawer(false);
    return { skipViewportOverwrite: false, switchedModel };
  }

  if (incomingId) {
    timelineSelection = { fromId: incomingId, toId: incomingId };
    activeIterationId = incomingId;
    pendingNewIterationId = null;
  }
  renderTimelineBar(true);
  maybeAutoOpenHistoryDrawer(Boolean(payload.isDiff));
  return { skipViewportOverwrite: false, switchedModel };
}

let pendingExternalPinTransition = false;

function syncPinsAfterRender(
  wasExternal: boolean,
  mode: '3d' | '2d',
  switchedModelByTimeline = false
): void {
  const nextIdentity =
    currentModelKey || currentProjectId || currentFileUri || currentDisplayName || 'model';
  const switchedModel =
    switchedModelByTimeline || (Boolean(lastModelIdentity) && nextIdentity !== lastModelIdentity);
  lastModelIdentity = nextIdentity;

  if (mode === '2d') {
    setPinModeEnabled(false);
    pinLeaderSvg.innerHTML = '';
    pinLeaderSvg.classList.add('hidden');
    pinOverlay.classList.add('hidden');
    closePinPopover();
    updatePinHud();
    return;
  }

  if (switchedModel) {
    // Timeline hydration may already have restored persistedPins for the new model
    if (spatialPins.length === 0) {
      clearAllPins(false);
    } else {
      rebuildPinMarkers();
    }
  } else if (wasExternal && spatialPins.length > 0) {
    transitionPinsToPriorTurn();
  } else if (spatialPins.length > 0) {
    rebuildPinMarkers();
  } else {
    updatePinHud();
  }
}

function buildPreviousIterationDiffContext(
  iterId: string | null
): CustomizerRenderDiffContext | undefined {
  if (!iterId || timelineIterations.length < 2) return undefined;
  const idx = timelineIterations.findIndex((it) => it.id === iterId);
  if (idx <= 0) return undefined;
  const curr = timelineIterations[idx];
  for (let i = idx - 1; i >= 0; i--) {
    const prev = timelineIterations[i];
    const prevEntry = standaloneTimelineMap.get(prev.id);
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

function applyRenderResult(
  payload: RenderPayload,
  preserveCamera: boolean,
  isExternalToolResult = false
): void {
  setSpinner(false);
  if (!isCheckingOutIteration) {
    setCheckoutProgressBanner(false, undefined, undefined, false);
  }
  if (isExternalToolResult) {
    pendingExternalPinTransition = true;
  }

  const timelineSync = syncTimelineFromPayload(payload, isExternalToolResult);
  if (timelineSync.slideDiffTo) {
    pendingExternalPinTransition = false;
    void loadIterationDiff(
      timelineSync.slideDiffTo.fromId,
      timelineSync.slideDiffTo.toId,
      'csg3',
      true
    );
    return;
  }
  if (timelineSync.skipViewportOverwrite) {
    pendingExternalPinTransition = false;
    return;
  }

  const sameModelPreserveCamera =
    preserveCamera ||
    (isExternalToolResult && !timelineSync.switchedModel && Boolean(lastModelIdentity));

  if (payload.displayName) {
    currentDisplayName = payload.displayName;
    hudFile.textContent = currentDisplayName;
  }
  if (typeof payload.sourceCode === 'string') {
    currentSourceCode = payload.sourceCode;
  }
  const viewingHistorical = isViewingHistoricalIteration();
  if (isExternalToolResult) {
    currentFileUri = null;
    currentProjectId = payload.projectId ?? null;
    if (customizerDebounce) {
      clearTimeout(customizerDebounce);
      customizerDebounce = undefined;
    }
    customizerOverrides = { ...(payload.overrides ?? {}) };
    liveCustomizerOverrides = { ...customizerOverrides };
    customizerSchemaKey = '';
  } else {
    if (payload.projectId !== undefined) {
      currentProjectId = payload.projectId;
    }
    if (!payload.isDiff && !viewingHistorical && customizerDebounce === undefined) {
      const nextLive =
        payload.overrides !== undefined ? { ...payload.overrides } : { ...liveCustomizerOverrides };
      customizerOverrides = nextLive;
      liveCustomizerOverrides = { ...nextLive };
    }
  }

  btnDiff.classList.toggle('hidden', isStandaloneMode || !currentProjectId);

  const displayedOverrides: Record<string, ParameterValue> =
    viewingHistorical || payload.isDiff ? { ...(payload.overrides ?? {}) } : customizerOverrides;
  const resolvedParams: CustomizerParameter[] | undefined =
    payload.parameters ??
    (typeof payload.sourceCode === 'string' && payload.sourceCode.trim().length > 0
      ? parseCustomizerParameters(payload.sourceCode)
      : payload.parameterState !== undefined
        ? []
        : undefined);
  const activeSummaryForParams = getActiveIterationSummary();
  const isMissingMetadata = Boolean(
    payload.parameterMetadataMissing ||
      (viewingHistorical &&
        !payload.isDiff &&
        (activeSummaryForParams?.parameterMetadataMissing ||
          (resolvedParams === undefined && !payload.parameterState)))
  );

  let customizerDiffCtx: CustomizerRenderDiffContext | undefined;
  let baselineMissingMetadata = false;
  let baselineLabelForNote: string | undefined;
  if (payload.isDiff) {
    const fromIterSummary = payload.fromIterationId
      ? timelineIterations.find((it) => it.id === payload.fromIterationId)
      : undefined;
    const fromEntry = payload.fromIterationId
      ? standaloneTimelineMap.get(payload.fromIterationId)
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
  } else if (viewingHistorical && !isMissingMetadata) {
    customizerDiffCtx = buildPreviousIterationDiffContext(activeIterationId);
  }

  if (resolvedParams !== undefined || customizerDiffCtx || isMissingMetadata || baselineMissingMetadata) {
    const paramsForUi = resolvedParams ?? [];
    const customizerUiOptions: CustomizerRenderOptions = {
      ...(isMissingMetadata ? { missingMetadata: true } : {}),
      ...(baselineMissingMetadata ? { baselineMissingMetadata: true } : {}),
      versionLabel: payload.toLabel || activeSummaryForParams?.label || undefined,
      baselineLabel: baselineLabelForNote,
    };
    const key = JSON.stringify({
      name: currentDisplayName,
      proj: currentProjectId,
      iter: activeIterationId,
      isDiff: Boolean(payload.isDiff),
      fromIter: payload.fromIterationId ?? null,
      params: paramsForUi,
      overrides: displayedOverrides,
      diffCtx: customizerDiffCtx ?? null,
      opts: customizerUiOptions,
    });
    if (key !== customizerSchemaKey) {
      customizerSchemaKey = key;
      renderCustomizerUI(paramsForUi, displayedOverrides, customizerDiffCtx, customizerUiOptions);
    }
  }

  renderConsoleLogs(payload.logs ?? [], payload.error);

  if (payload.empty) {
    pendingExternalPinTransition = false;
    activeSingleDescription = null;
    exitDiffMode(false);
    clearAllPins(false);
    setPinModeEnabled(false);
    hudFile.textContent = 'OpenSCAD Preview';
    hudStats.textContent = 'No file selected';
    updateHudChangeDescription();
    showEmptyState(
      'No OpenSCAD Model Selected',
      'Open a .scad file in the workspace or ask the agent to preview a .scad file or code snippet.'
    );
    return;
  }

  if (payload.cancelled) {
    pendingExternalPinTransition = false;
    hudStats.textContent = 'Render cancelled';
    return;
  }

  if (!payload.ok || payload.status === 'error') {
    pendingExternalPinTransition = false;
    exitDiffMode(false);
    const activeIter = getActiveIterationSummary();
    activeSingleDescription = payload.description ?? activeIter?.description ?? null;
    hudFile.textContent = activeIter
      ? `${currentDisplayName} (${activeIter.label} · Error)`
      : currentDisplayName;
    hudStats.textContent = payload.timedOut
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
    updateHistoricalCustomizerGuard();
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

  const wasExternal = pendingExternalPinTransition;
  pendingExternalPinTransition = false;

  hideEmptyState();
  if (payload.isDiff && payload.dataText !== undefined && payload.headDataText !== undefined) {
    const fromLabel = payload.fromLabel || payload.headRef || 'HEAD';
    const toLabel = payload.toLabel || 'Working';
    const rangeLabel =
      payload.fromLabel && payload.toLabel ? `${payload.fromLabel}→${payload.toLabel}` : `${fromLabel}→${toLabel}`;
    const fromIterSummary = payload.fromIterationId
      ? timelineIterations.find((it) => it.id === payload.fromIterationId)
      : undefined;
    const toIterSummary = payload.toIterationId
      ? timelineIterations.find((it) => it.id === payload.toIterationId)
      : undefined;
    activeDiffRef = fromLabel;
    activeDiffFromLabel = fromLabel;
    activeDiffToLabel = toLabel;
    activeDiffFromDescription = payload.fromDescription ?? fromIterSummary?.description ?? null;
    activeDiffToDescription = payload.toDescription ?? toIterSummary?.description ?? null;
    activeDiffRangeLabel = rangeLabel;
    activeDiffComputationMode = payload.computationMode ?? 'overlay';
    activeDiffMode = 'overlay';

    if (timelineIterations.length > 0) {
      const desc = getDisplayDescendingIterations();
      const { toDescIdx, fromDescIdx } = getSelectionDescIndices(timelineSelection, desc);
      const isDiffSel = toDescIdx < fromDescIdx;
      renderHistoryDiffNotes(
        isDiffSel ? desc[toDescIdx] : toIterSummary,
        isDiffSel ? desc[fromDescIdx] : fromIterSummary,
        true
      );
    }

    if (payload.fromIterationId) {
      cacheViewerMesh(
        currentModelKey,
        payload.fromIterationId,
        payload.mode === '2d' ? '2d' : '3d',
        payload.headDataText
      );
    }
    if (payload.toIterationId) {
      cacheViewerMesh(
        currentModelKey,
        payload.toIterationId,
        payload.mode === '2d' ? '2d' : '3d',
        payload.dataText
      );
    }

    if (payload.mode === '2d') {
      currentMode = '2d';
      currentBounds = null;
      currentTriangleCount = 0;
      activeDiffSurfaceCounts = null;
      canvas3d.classList.add('hidden');
      viewer2dEl.classList.remove('hidden');
      try {
        const unchangedSvg =
          payload.computationMode === 'csg3' ? (payload.unchangedDataText ?? '') : '';
        const addedSvg =
          payload.computationMode === 'csg3' ? (payload.addedDataText ?? '') : payload.dataText;
        const removedSvg =
          payload.computationMode === 'csg3' ? (payload.removedDataText ?? '') : payload.headDataText;
        viewer2d.setDiffSvgs(
          unchangedSvg,
          addedSvg,
          removedSvg,
          diffLayerVisibility,
          sameModelPreserveCamera,
          payload.headDataText,
          payload.dataText
        );
        hudFile.textContent = `${currentDisplayName} (${rangeLabel})`;
        diffRefLabel.textContent = 'Removed';
        hudDiff.classList.remove('hidden');
        btnDiff.classList.add('active');
        applyDiffLayerVisibilityUi();
        const fallbackNote = payload.fallbackReason ? ` (Overlay: ${payload.fallbackReason})` : '';
        hudStats.textContent = `2D Diff ${rangeLabel}${fallbackNote} · ${Math.round(payload.durationMs ?? 0)} ms`;
        syncSplitWipeUi();
        syncPinsAfterRender(wasExternal, '2d', timelineSync.switchedModel);
        syncMeasureModeForActiveViewport('2d');
        updateHistoricalCustomizerGuard();
      } catch (err) {
        showEmptyState('SVG Diff Error', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    currentMode = '3d';
    viewer2dEl.classList.add('hidden');
    canvas3d.classList.remove('hidden');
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
      activeDiffStats = threeWayStats;
      currentBounds = threeWayStats.combinedBounds;
      currentTriangleCount = currentMesh.triangleCount;
      hudFile.textContent = `${currentDisplayName} (${rangeLabel})`;
      diffRefLabel.textContent = 'Removed';
      renderer3d.resize();
      if (isThreeWay) {
        activeDiffSurfaceCounts = null;
        renderer3d.setThreeWayDiffMeshes(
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
          activeDiffSurfaceCounts = {
            unchangedTriangles: surfaceDiff.unchangedTriangles,
            addedTriangles: surfaceDiff.addedTriangles,
            removedTriangles: surfaceDiff.removedTriangles,
          };
          renderer3d.setThreeWayDiffMeshes(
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
          activeDiffSurfaceCounts = null;
          renderer3d.setDiffMeshes(currentMesh, headMesh, sameModelPreserveCamera, 'overlay');
        }
      }
      applyDiffLayerVisibilityUi();
      hudDiff.classList.remove('hidden');
      btnDiff.classList.add('active');
      setDiffUiMode('overlay');
      syncPinsAfterRender(wasExternal, '3d', timelineSync.switchedModel);
      syncMeasureModeForActiveViewport('3d');
      updateHistoricalCustomizerGuard();
      if (!isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 560 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  exitDiffMode(false);
  const activeIter = getActiveIterationSummary();
  activeSingleDescription = payload.description ?? activeIter?.description ?? null;
  if (activeIter) {
    hudFile.textContent = `${currentDisplayName} (${activeIter.label})`;
    if (payload.dataText) {
      cacheViewerMesh(
        currentModelKey,
        activeIter.id,
        payload.mode === '2d' ? '2d' : '3d',
        payload.dataText
      );
    }
  }
  updateHudChangeDescription();
  const cachedSuffix = payload.cacheHit ? ' (cached)' : '';
  if (payload.mode === '2d' && payload.dataText) {
    currentMode = '2d';
    currentBounds = null;
    currentTriangleCount = 0;
    canvas3d.classList.add('hidden');
    viewer2dEl.classList.remove('hidden');
    try {
      viewer2d.setSvg(payload.dataText, sameModelPreserveCamera);
      hudStats.textContent = `2D SVG · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      syncPinsAfterRender(wasExternal, '2d', timelineSync.switchedModel);
      syncMeasureModeForActiveViewport('2d');
      updateHistoricalCustomizerGuard();
    } catch (err) {
      showEmptyState('SVG Parse Error', err instanceof Error ? err.message : String(err));
    }
  } else if (payload.dataText) {
    currentMode = '3d';
    viewer2dEl.classList.add('hidden');
    canvas3d.classList.remove('hidden');
    try {
      const mesh = parseOffMesh(payload.dataText);
      currentBounds = mesh.bounds;
      currentTriangleCount = mesh.triangleCount;
      renderer3d.resize();
      renderer3d.setMesh(mesh, sameModelPreserveCamera);
      const [sx, sy, sz] = mesh.bounds.size;
      hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${mesh.triangleCount.toLocaleString()} tris · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      syncPinsAfterRender(wasExternal, '3d', timelineSync.switchedModel);
      syncMeasureModeForActiveViewport('3d');
      updateHistoricalCustomizerGuard();
      if (!isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 560 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
  }
}

function syncMeasureModeForActiveViewport(mode: '2d' | '3d'): void {
  if (mode === '2d') {
    renderer3d.setMeasureMode(false, false);
    viewer2d.setMeasureMode(measureMode, false);
    renderMeasureOverlayFrame(null);
    renderMeasureReticleSvg(null);
    renderKeptMeasurementPills();
    handleMeasurementUpdate(viewer2d.getMeasurementState());
  } else {
    viewer2d.setMeasureMode(false, false);
    renderer3d.setMeasureMode(measureMode, false);
    renderKeptMeasurementPills();
    handleMeasurementUpdate(renderer3d.getMeasurementState());
  }
}

function setDiffUiMode(mode: DiffDisplayMode): void {
  activeDiffMode = mode;
  document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.diffMode === mode);
  });
  renderer3d.setDiffDisplayMode(mode);
  if (activeDiffStats) {
    if ('computationMode' in activeDiffStats) {
      if (activeDiffStats.computationMode !== 'csg3' && activeDiffSurfaceCounts) {
        hudStats.textContent = formatSurfaceDiffHudStats(
          activeDiffStats,
          activeDiffSurfaceCounts,
          mode,
          activeDiffRangeLabel || activeDiffRef
        );
      } else {
        hudStats.textContent = formatThreeWayDiffHudStats(
          activeDiffStats,
          mode,
          activeDiffRangeLabel || activeDiffRef
        );
      }
    } else {
      hudStats.textContent = formatDiffHudStats(activeDiffStats, mode, activeDiffRef);
    }
  }
  syncSplitWipeUi();
  updateExportStlButtonState();
}

function exitDiffMode(restoreNormal = true): void {
  activeDiffStats = null;
  activeDiffRangeLabel = null;
  activeDiffFromDescription = null;
  activeDiffToDescription = null;
  activeDiffComputationMode = 'overlay';
  activeDiffSurfaceCounts = null;
  hudDiff.classList.add('hidden');
  btnDiff.classList.remove('active');
  renderer3d.setSplitWipeMode(false);
  viewer2d.setSplitWipeMode(false);
  if (restoreNormal) {
    renderer3d.clearDiffMode();
    if (timelineSelection && timelineSelection.fromId !== timelineSelection.toId) {
      timelineSelection = { fromId: timelineSelection.toId, toId: timelineSelection.toId };
      renderTimelineBar(false);
    } else if (timelineIterations.length > 0) {
      const desc = getDisplayDescendingIterations();
      const { toDescIdx, fromDescIdx } = getSelectionDescIndices(timelineSelection, desc);
      renderHistoryDiffNotes(desc[toDescIdx], desc[fromDescIdx], false);
    }
    const activeIter = getActiveIterationSummary();
    hudFile.textContent = activeIter ? `${currentDisplayName} (${activeIter.label})` : currentDisplayName;
    if (currentBounds) {
      const [sx, sy, sz] = currentBounds.size;
      hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${currentTriangleCount.toLocaleString()} tris`;
    }
    rebuildPinMarkers();
    updateHistoricalCustomizerGuard();
  }
  syncSplitWipeUi();
  updateExportStlButtonState();
}

async function requestServerDiff(): Promise<void> {
  if (!currentProjectId) return;
  const gen = ++renderGeneration;
  const reqKey = `diff_${gen}`;
  activeRequestKey = reqKey;
  setCheckoutProgressBanner(
    true,
    'HEAD',
    `Checking out HEAD & diffing ${currentDisplayName}…`,
    false
  );
  try {
    const res = await rpcRequest('tools/call', {
      name: 'diff_openscad',
      arguments: {
        projectId: currentProjectId,
        displayName: currentDisplayName,
        overrides: customizerOverrides,
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('diff'),
      },
    });
    if (gen !== renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, true);
    } else {
      setCheckoutProgressBanner(false, undefined, undefined, false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    setCheckoutProgressBanner(false, undefined, undefined, false);
    showEmptyState('Diff Error', err instanceof Error ? err.message : String(err));
  }
}

async function fetchDeferredSingleAsset(deferredMeshId: string): Promise<RenderPayload | undefined> {
  const res = await rpcRequest('tools/call', {
    name: 'render_scad',
    arguments: { deferredMeshId },
  });
  return res.structuredContent as RenderPayload | undefined;
}

async function fetchDeferredMesh(
  originPayload: RenderPayload,
  preserveCamera: boolean
): Promise<void> {
  const gen = ++renderGeneration;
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
      if (gen !== renderGeneration) return;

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
      if (gen !== renderGeneration) return;
    }
    const fallbackFromIter = originPayload.fromIterationId
      ? timelineIterations.find((it) => it.id === originPayload.fromIterationId)
      : undefined;
    const fallbackToIter = originPayload.toIterationId
      ? timelineIterations.find((it) => it.id === originPayload.toIterationId)
      : undefined;
    if (
      fallbackFromIter &&
      fallbackToIter &&
      fallbackFromIter.id !== fallbackToIter.id &&
      canDiffIterationPair(fallbackFromIter, fallbackToIter) &&
      currentModelKey
    ) {
      setSpinner(false);
      await loadIterationDiff(
        fallbackFromIter.id,
        fallbackToIter.id,
        originPayload.computationMode ?? 'csg3',
        preserveCamera
      );
      return;
    }
    if (currentProjectId) {
      setSpinner(false);
      await requestServerDiff();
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
      if (gen !== renderGeneration) return;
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
      if (gen !== renderGeneration) return;
    }
  }
  if (currentProjectId || currentSourceCode) {
    await requestServerRender(preserveCamera);
    return;
  }
  setSpinner(false);
  showEmptyState(
    'Geometry Expired',
    'Deferred geometry is no longer cached. Re-run preview to regenerate.'
  );
}

function buildRenderArgs(
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg',
  recordTrigger?: 'manual' | 'customizer_save',
  changeDescription?: string
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    displayName: currentDisplayName,
    overrides: customizerOverrides,
  };
  if (currentProjectId) {
    args.projectId = currentProjectId;
  } else {
    args.code = currentSourceCode;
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

async function requestServerRender(
  preserveCamera: boolean,
  recordTrigger?: 'manual' | 'customizer_save',
  changeDescription?: string,
  nonBlocking = false
): Promise<void> {
  if (!currentProjectId && !currentSourceCode) return;
  const gen = ++renderGeneration;
  const reqKey = `req_${gen}`;
  activeRequestKey = reqKey;
  if (!nonBlocking) {
    setSpinner(true, `Rendering ${currentDisplayName}...`, true);
  }
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        ...buildRenderArgs(undefined, recordTrigger, changeDescription),
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('render'),
      },
    });
    if (gen !== renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, preserveCamera);
    } else if (!nonBlocking) {
      setSpinner(false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    if (!nonBlocking) {
      setSpinner(false);
    }
    showEmptyState('Render Error', err instanceof Error ? err.message : String(err));
  }
}

async function exportStlToWorkspace(): Promise<void> {
  if (isStandaloneMode || currentMode === '2d' || isExportingStl) return;
  if (!currentProjectId && !currentFileUri && !currentSourceCode.trim()) return;

  const baseName =
    (currentDisplayName || 'model.scad')
      .replace(/\.scad$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^\.+/, '') || 'model';
  const targetFileName = getDefaultExportStlFilename();
  const exportVersionLabel = getActiveExportVersionLabel();
  const exportIterationId = getActiveExportIterationId();
  const canAskAgentForWorkspace = Boolean(
    !currentProjectId && currentFileUri && canSendMessage && !isGlobalHostView
  );

  // Run completely non-blocking in background WASM worker: never cover the 3D viewport with #spinner
  isExportingStl = true;
  updateExportStlButtonState();
  showActionToast(`Exporting ${targetFileName}…`);
  try {
    const args: Record<string, unknown> = {
      action: 'export',
      exportFormat: 'stl',
      displayName: currentDisplayName || `${baseName}.scad`,
    };
    if (exportIterationId || timelineIterations.length > 0) {
      args.versionLabel = exportVersionLabel;
    }
    if (exportIterationId) {
      args.iterationId = exportIterationId;
    }
    if (currentProjectId) {
      args.projectId = currentProjectId;
    } else if (currentSourceCode) {
      args.code = currentSourceCode;
    }
    if (currentModelKey) {
      args.modelKey = currentModelKey;
    }
    if (!exportIterationId && Object.keys(customizerOverrides).length > 0) {
      args.overrides = customizerOverrides;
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

    if (sc.needsWorkspacePath && canSendMessage && !isGlobalHostView) {
      try {
        await rpcRequest('ui/message', {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Export ${currentDisplayName || `${baseName}.scad`} to ${targetFileName} in the workspace using export_openscad (OpenSCAD WASM).`,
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
    isExportingStl = false;
    updateExportStlButtonState();
  }
}

async function triggerExport(format: ExportFormat): Promise<void> {
  const baseName = currentDisplayName.replace(/\.scad$/i, '');
  if (format === 'png') {
    try {
      const b64 =
        currentMode === '2d'
          ? await viewer2d.capturePngBase64(SNAPSHOT_MAX_WIDTH)
          : getVisibleViewPins().length > 0
            ? renderer3d.captureAnnotatedPngBase64(
                collectVisiblePinCallouts(),
                SNAPSHOT_MAX_WIDTH,
                collectVisibleMeasurementCallouts()
              )
            : renderer3d.capturePngBase64(SNAPSHOT_MAX_WIDTH);
      triggerBrowserDownload(
        new Blob([base64ToArrayBuffer(b64)], { type: 'image/png' }),
        `${baseName}.png`
      );
    } catch (err) {
      renderConsoleLogs([], `PNG export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  if (!currentProjectId && !currentSourceCode) return;
  setSpinner(true, `Exporting ${format.toUpperCase()}...`);
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: buildRenderArgs(format),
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

interface CapturedSnapshot {
  pngBase64: string | null;
  snapshotPath: string | null;
}

const MAX_INLINE_MESSAGE_PNG_B64_CHARS = 750_000;

async function captureAndSaveSnapshot(): Promise<CapturedSnapshot> {
  if (isStandaloneMode) {
    return { pngBase64: null, snapshotPath: null };
  }
  let pngBase64: string | null = null;
  try {
    const captured =
      currentMode === '2d'
        ? await viewer2d.capturePngBase64(SNAPSHOT_MAX_WIDTH)
        : renderer3d.captureAnnotatedPngBase64(
            collectVisiblePinCallouts(),
            SNAPSHOT_MAX_WIDTH,
            collectVisibleMeasurementCallouts()
          );
    pngBase64 = captured || null;
  } catch {
    // Gracefully fall back to text-only dispatch (e.g. when 2D sandbox CSP blocks blob rasterization)
    return { pngBase64: null, snapshotPath: null };
  }

  if (!pngBase64) {
    return { pngBase64: null, snapshotPath: null };
  }

  const iterationLabel = activeDiffRangeLabel || getActiveIterationSummary()?.label || undefined;

  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'save_snapshot',
        projectId: currentProjectId ?? undefined,
        displayName: currentDisplayName,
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

function flashButtonLabel(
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

async function sendUiMessageWithOptionalImage(params: {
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

async function fetchHistoricalPinCodeDiffs(): Promise<HistoricalCodeDiffEntry[]> {
  if (isStandaloneMode || !currentModelKey || spatialPins.length === 0) {
    return [];
  }
  const latest = getLatestTimelineIteration();
  const iterIds = new Set<string>();
  for (const pin of spatialPins) {
    if (pin.iterationId && (!latest || pin.iterationId !== latest.id)) {
      iterIds.add(pin.iterationId);
    }
  }
  if (timelineSelection && timelineSelection.fromId !== timelineSelection.toId) {
    if (!latest || timelineSelection.fromId !== latest.id) {
      iterIds.add(timelineSelection.fromId);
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
        modelKey: currentModelKey,
        iterationIds: [...iterIds],
        targetIterationId: latest?.id,
        projectId: currentProjectId ?? undefined,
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

async function dispatchToAgent(
  mode: 'attach' | 'message' | 'new_thread',
  triggerButton?: HTMLButtonElement
): Promise<void> {
  if (isStandaloneMode || isGlobalHostView) return;
  if (mode === 'attach' && !canUpdateModelContext) return;
  if (mode === 'message' && !canSendMessage) return;
  if (mode === 'new_thread' && !canSendNewThread) return;

  const button =
    triggerButton ??
    (mode === 'attach'
      ? btnAttach
      : mode === 'new_thread'
        ? btnSendNewThread
        : btnSendAgent);
  const idleLabel = button.textContent || 'Send to Agent';

  button.disabled = true;
  try {
    const [{ pngBase64, snapshotPath }, historicalCodeDiffs] = await Promise.all([
      captureAndSaveSnapshot(),
      fetchHistoricalPinCodeDiffs(),
    ]);
    const activeIter = getActiveIterationSummary();
    const spatialMeasurement = buildSpatialMeasurementVector(currentMeasurement);
    const modeKeptMeasurements = keptMeasurements.filter(
      (km) => Boolean(km.is2d) === (currentMode === '2d')
    );
    const fullTelemetryText = formatSpatialPromptPayload({
      displayName: currentDisplayName,
      mode: currentMode,
      bounds: currentBounds,
      triangleCount: currentTriangleCount,
      cameraPose: currentMode === '3d' ? renderer3d.getCameraPoseSummary() : null,
      pins: spatialPins,
      overrides: customizerOverrides,
      measurement: spatialMeasurement,
      keptMeasurements: modeKeptMeasurements.length > 0 ? modeKeptMeasurements : undefined,
      xrayMode: currentMode === '3d' && renderer3d.isXRayActive(),
      snapshotPath,
      activeIterationLabel: activeIter?.label,
      diffRangeLabel: activeDiffRangeLabel ?? undefined,
      historicalCodeDiffs: historicalCodeDiffs.length > 0 ? historicalCodeDiffs : undefined,
    });

    if (mode === 'attach') {
      await rpcRequest('ui/update-model-context', {
        content: [{ type: 'text', text: fullTelemetryText }],
      });
      if (triggerButton === btnPinSend) {
        closePinPopover();
      }
      flashButtonLabel(button, 'Attached ✓', idleLabel, () => updatePinCardSendButton());
      return;
    }

    if (mode === 'message') {
      // Step 1: Silently inject full CAD telemetry & historical .scad diffs into hidden model context
      let hiddenContextSent = false;
      if (canUpdateModelContext) {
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
        displayName: currentDisplayName,
        pins: spatialPins,
        measurement: spatialMeasurement,
        snapshotPath,
        includeSnapshotPathFallback: false,
      });
      const cleanFallbackText = formatUserVisiblePinMessage({
        displayName: currentDisplayName,
        pins: spatialPins,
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
        if (triggerButton === btnPinSend) {
          closePinPopover();
        }
        flashButtonLabel(button, 'Sent ✓', idleLabel, () => updatePinCardSendButton());
      } catch {
        if (hiddenContextSent) {
          if (triggerButton === btnPinSend) {
            closePinPopover();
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
      if (canUpdateModelContext) {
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

async function loadAntigravityFile(name: string, resourceUri: string): Promise<void> {
  const gen = ++renderGeneration;
  currentFileUri = resourceUri;
  currentProjectId = null;
  currentModelKey = null;
  currentDisplayName = name;
  timelineIterations = [];
  timelineSelection = null;
  pendingNewIterationId = null;
  activeIterationId = null;
  activeDiffRangeLabel = null;
  activeDiffFromDescription = null;
  activeDiffToDescription = null;
  activeSingleDescription = null;
  restoreDriftPendingIterId = null;
  historyLoadedViaFileOpen = false;
  historyDrawerUserToggled = false;
  clearViewerRevisionCaches();
  clearAllPins(false);
  clearAllKeptMeasurements();
  renderTimelineBar(false);
  lastModelIdentity = resourceUri;
  hudFile.textContent = name;
  updateHudChangeDescription();
  setSpinner(true, `Loading ${name}...`);
  try {
    const res = await rpcRequest('resources/read', { uri: resourceUri });
    if (gen !== renderGeneration) return;
    const contents = (res.contents as Array<{ text?: string; blob?: string }> | undefined) ?? [];
    const first = contents[0];
    if (first?.text !== undefined) {
      currentSourceCode = first.text;
    } else if (first?.blob) {
      currentSourceCode = new TextDecoder('utf-8').decode(base64ToArrayBuffer(first.blob));
    } else {
      throw new Error('File content was empty.');
    }
    if (customizerDebounce) {
      clearTimeout(customizerDebounce);
      customizerDebounce = undefined;
    }
    customizerOverrides = {};
    liveCustomizerOverrides = {};
    customizerUserDismissedWhileHistorical = false;
    customizerSchemaKey = '';
    // Match & hydrate persisted Design History immediately in parallel with WASM render
    void hydrateHistoryForOpenedFile(name, currentSourceCode, resourceUri);
    await requestServerRender(false);
  } catch (err) {
    if (gen !== renderGeneration) return;
    setSpinner(false);
    showEmptyState('Failed to Open File', err instanceof Error ? err.message : String(err));
  }
}

// Toolbar bindings
btnRender.addEventListener('click', () => {
  // Always re-render latest workspace/inline source and record as manual iteration
  pendingNewIterationId = null;
  restoreDriftPendingIterId = null;
  void requestServerRender(true, 'manual');
});
btnCancelRender?.addEventListener('click', () => {
  const keyToCancel = activeRequestKey;
  renderGeneration++;
  setSpinner(false);
  setCheckoutProgressBanner(false, undefined, undefined, false);
  hudStats.textContent = 'Render cancelled';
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
btnSendAgent.addEventListener('click', () => void dispatchToAgent('message'));
btnSendNewThread.addEventListener('click', () => void dispatchToAgent('new_thread'));
btnAttach.addEventListener('click', () => void dispatchToAgent('attach'));

function showActionToast(message: string, durationMs = 1500): void {
  if (!toastPill) return;
  toastPill.textContent = message;
  toastPill.classList.add('visible');
  if (vcToastTimer) clearTimeout(vcToastTimer);
  vcToastTimer = setTimeout(() => {
    toastPill.classList.remove('visible');
    vcToastTimer = null;
  }, durationMs);
}

function updateOverlayStackOffsets(): void {
  const stackHeight = hudTopLeftStack ? hudTopLeftStack.offsetHeight : hudInfo?.offsetHeight ?? 0;
  const stackBottom = Math.max(48, 10 + stackHeight + 6);
  viewportContainer.style.setProperty('--hud-stack-bottom', `${stackBottom}px`);

  if (splitLabelLeft && !splitLabelLeft.classList.contains('hidden')) {
    let leftClear = stackBottom + 2;
    if (
      diffModeBar &&
      !diffModeBar.classList.contains('hidden') &&
      viewportContainer.classList.contains('vp-diff-left')
    ) {
      leftClear = Math.max(leftClear, stackBottom + diffModeBar.offsetHeight + 8);
    }
    splitLabelLeft.style.top = `${Math.max(58, leftClear)}px`;
  }
}

function syncProjectionControls(): void {
  const isOrtho = renderer3d.getProjection() === 'orthographic';
  if (btnViewOrtho) {
    btnViewOrtho.classList.toggle('active', isOrtho);
    btnViewOrtho.setAttribute('aria-checked', String(isOrtho));
  }
  if (vcMenuProj) {
    vcMenuProj.classList.toggle('active', isOrtho);
    vcMenuProj.setAttribute('aria-checked', String(isOrtho));
  }
  if (vcProjLabel) {
    vcProjLabel.textContent = isOrtho ? 'ORTHO' : 'PERSP';
  }
  if (viewcubeWidget) {
    viewcubeWidget.classList.toggle('is-ortho', isOrtho);
  }
}

function toggleProjectionMode(): void {
  if (currentMode !== '3d') return;
  const next = renderer3d.getProjection() === 'perspective' ? 'orthographic' : 'perspective';
  renderer3d.setProjection(next);
  syncProjectionControls();
  showActionToast(next === 'orthographic' ? 'Projection: Orthographic' : 'Projection: Perspective');
}

function setViewPopoverOpen(open: boolean): void {
  if (!viewPopover || !btnView) return;
  if (open) {
    setDisplayPopoverOpen(false);
    setVcContextMenuOpen(false);
  }
  viewPopover.classList.toggle('hidden', !open);
  btnView.setAttribute('aria-expanded', String(open));
  btnView.classList.toggle('active', open);
}

function setVcContextMenuOpen(open: boolean): void {
  if (!vcContextMenu || !vcCaretBtn) return;
  if (currentMode !== '3d') open = false;
  if (open) {
    setViewPopoverOpen(false);
    setDisplayPopoverOpen(false);
    setVcHoverRegion(null);
  }
  vcContextMenu.classList.toggle('hidden', !open);
  vcCaretBtn.setAttribute('aria-expanded', String(open));
}

function setShortcutsModalOpen(open: boolean): void {
  if (!shortcutsModal) return;
  if (open) {
    setViewPopoverOpen(false);
    setDisplayPopoverOpen(false);
    setVcContextMenuOpen(false);
    syncShortcutsModalState();
  }
  shortcutsModal.classList.toggle('hidden', !open);
}

function closeAllMenusAndModals(): boolean {
  let closed = false;
  if (shortcutsModal && !shortcutsModal.classList.contains('hidden')) {
    setShortcutsModalOpen(false);
    closed = true;
  }
  if (viewPopover && !viewPopover.classList.contains('hidden')) {
    setViewPopoverOpen(false);
    closed = true;
  }
  if (vcContextMenu && !vcContextMenu.classList.contains('hidden')) {
    setVcContextMenuOpen(false);
    closed = true;
  }
  if (!displayPopover.classList.contains('hidden')) {
    setDisplayPopoverOpen(false);
    closed = true;
  }
  if (!pinPopover.classList.contains('hidden')) {
    closePinPopover();
    closed = true;
  }
  return closed;
}

function syncViewCubeModeUi(): void {
  const is2d = currentMode === '2d';
  viewportContainer.classList.toggle('mode-2d', is2d);
  if (viewcubeWidget) {
    viewcubeWidget.classList.toggle('hidden', is2d);
  }
  if (is2d) {
    setVcContextMenuOpen(false);
    setVcHoverRegion(null);
  }
  btnMeasure.disabled = false;
  btnMeasure.title = is2d
    ? 'Measure 2D distance & circles (M, Tab for X/Y lock)'
    : 'Measure 3D distance, wall thickness & angles (M, W, Tab)';
  document.querySelectorAll<HTMLButtonElement>('#view-popover .preset').forEach((btn) => {
    btn.disabled = is2d;
  });
  if (btnViewOrtho) {
    btnViewOrtho.disabled = is2d;
  }
  syncProjectionControls();
  syncShortcutsModalState();
  if (!is2d) {
    syncViewCubeTransform();
  }
  updateExportStlButtonState();
  updateOverlayStackOffsets();
}

function setVcHoverRegion(regionId: ViewCubeRegionId | null): void {
  if (vcCurrentHoverRegion === regionId) return;
  if (vcCurrentHoverRegion) {
    const prevCells = vcRegionCells.get(vcCurrentHoverRegion);
    if (prevCells) {
      for (const cell of prevCells) cell.classList.remove('vc-hot');
    }
  }
  vcCurrentHoverRegion = regionId;
  if (regionId) {
    const nextCells = vcRegionCells.get(regionId);
    if (nextCells) {
      for (const cell of nextCells) cell.classList.add('vc-hot');
    }
    if (vcHoverReadout) {
      vcHoverReadout.textContent = VIEWCUBE_REGIONS[regionId].label;
      vcHoverReadout.classList.add('visible');
    }
  } else if (vcHoverReadout) {
    vcHoverReadout.classList.remove('visible');
  }
}

function initStaticTriadPool(): void {
  if (!vcTriadAxes || vcTriadPool.size > 0) return;
  const svgNS = 'http://www.w3.org/2000/svg';
  const defs: Array<{ id: 'x' | 'y' | 'z'; label: string; color: string }> = [
    { id: 'x', label: 'X', color: '#f24d4d' },
    { id: 'y', label: 'Y', color: '#40d959' },
    { id: 'z', label: 'Z', color: '#4d99ff' },
  ];
  for (const d of defs) {
    const group = document.createElementNS(svgNS, 'g');
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', '12');
    line.setAttribute('y1', '74');
    line.setAttribute('stroke', d.color);
    line.setAttribute('stroke-width', '1.8');
    line.setAttribute('stroke-linecap', 'round');

    const text = document.createElementNS(svgNS, 'text');
    text.setAttribute('fill', d.color);
    text.setAttribute('font-size', '6.6');
    text.setAttribute('font-weight', '700');
    text.setAttribute('font-family', 'monospace');
    text.setAttribute('text-anchor', 'middle');
    text.textContent = d.label;

    group.appendChild(line);
    group.appendChild(text);
    vcTriadAxes.appendChild(group);
    vcTriadPool.set(d.id, { group, line, text });
  }
  vcTriadOriginDot = document.createElementNS(svgNS, 'circle');
  vcTriadOriginDot.setAttribute('cx', '12');
  vcTriadOriginDot.setAttribute('cy', '74');
  vcTriadOriginDot.setAttribute('r', '1.8');
  vcTriadAxes.appendChild(vcTriadOriginDot);
}

function mountFusionViewCube(): void {
  if (!vcCube || vcFaceEls.size > 0) return;
  vcCube.textContent = '';
  for (const face of VIEWCUBE_FACE_TOPOLOGY) {
    const faceEl = document.createElement('div');
    faceEl.className = `vc-face ${face.cls}`;
    let centerBtn: HTMLButtonElement | null = null;

    face.grid.forEach((regionId, idx) => {
      const reg = VIEWCUBE_REGIONS[regionId];
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.tabIndex = -1;
      cell.dataset.region = regionId;
      cell.dataset.face = face.id;
      cell.setAttribute('aria-label', `Snap camera to ${reg.label}`);
      if (idx === 4) {
        cell.className = 'vc-cell vc-cell-center';
        cell.textContent = face.text;
        centerBtn = cell;
      } else if (reg.kind === 'corner') {
        cell.className = 'vc-cell vc-cell-corner';
      } else {
        cell.className = 'vc-cell vc-cell-edge';
      }
      let list = vcRegionCells.get(regionId);
      if (!list) {
        list = [];
        vcRegionCells.set(regionId, list);
      }
      list.push(cell);
      faceEl.appendChild(cell);
    });

    vcCube.appendChild(faceEl);
    if (centerBtn) {
      vcFaceEls.set(face.id, {
        el: faceEl,
        centerBtn,
        fullText: face.text,
        shortText: face.shortText,
        normal: [face.normal[0], face.normal[1], face.normal[2]],
      });
    }
  }
  initStaticTriadPool();
}

function syncViewCubeTransform(): void {
  if (!vcCube || !viewcubeWidget || vcFaceEls.size === 0) return;
  const { theta, phi } = renderer3d.getCameraAngles();
  const basis = vcComputeCameraBasis(theta, phi);
  vcCube.style.transform = vcComputeCssMatrix3d(basis);

  const isLight =
    document.documentElement.dataset.theme === 'light' ||
    Boolean(document.body?.classList.contains('theme-light'));
  for (const entry of vcFaceEls.values()) {
    entry.el.style.setProperty('--vc-shade', vcComputeFaceShade(entry.normal, isLight).toFixed(3));
  }

  viewcubeWidget.classList.toggle('pole-active', vcIsPoleView(phi));
  syncProjectionControls();

  if (vcTriadAxes && vcTriadPool.size === 3) {
    const projected = vcProjectTriadAxes(basis, 12, 74, 11);
    const orderKey = `${projected[0].id}${projected[1].id}${projected[2].id}`;
    for (const axis of projected) {
      const nodes = vcTriadPool.get(axis.id);
      if (!nodes) continue;
      const op = axis.opacity.toFixed(2);
      nodes.line.setAttribute('x2', axis.x2.toFixed(1));
      nodes.line.setAttribute('y2', axis.y2.toFixed(1));
      nodes.line.setAttribute('opacity', op);
      nodes.text.setAttribute('x', axis.labelX.toFixed(1));
      nodes.text.setAttribute('y', axis.labelY.toFixed(1));
      nodes.text.setAttribute('opacity', op);
    }
    if (orderKey !== vcLastTriadOrderKey) {
      vcLastTriadOrderKey = orderKey;
      for (const axis of projected) {
        const nodes = vcTriadPool.get(axis.id);
        if (nodes) vcTriadAxes.appendChild(nodes.group);
      }
      if (vcTriadOriginDot) {
        vcTriadAxes.appendChild(vcTriadOriginDot);
      }
    }
    if (vcTriadOriginDot) {
      vcTriadOriginDot.setAttribute('fill', isLight ? '#475569' : '#cbd5e1');
    }
  }
}

function snapCameraToRegion(regionId: ViewCubeRegionId, fit = false): void {
  if (currentMode !== '3d') return;
  const reg = VIEWCUBE_REGIONS[regionId];
  if (!reg) return;
  renderer3d.animateToAngles(reg.theta, reg.phi, { fit, durationMs: 180 });
  showActionToast(`View: ${reg.label}${fit ? ' + Fit' : ''}`);
}

function snapCameraToPreset(preset: CameraPreset, fit = false): void {
  snapCameraToRegion(VIEWCUBE_PRESET_TO_REGION[preset], fit);
}

function syncResponsiveViewportLayout(): void {
  const appW = appEl ? appEl.clientWidth : window.innerWidth;
  if (appEl && appW > 0) {
    appEl.classList.toggle('narrow-pane', appW < 680);
  }

  const vpW = viewportContainer.clientWidth;
  if (vpW > 0) {
    const nextTier = vcComputeViewportTier(vpW);
    viewportContainer.classList.toggle('vc-compact', nextTier === 'compact');
    viewportContainer.classList.toggle('vc-micro', nextTier === 'micro');
    viewportContainer.classList.toggle('vp-diff-left', vpW < 620);
    viewportContainer.classList.toggle('vp-compact-bottom', vpW < 580);
    viewportContainer.classList.toggle('vp-stack-bottom', vpW < 360);

    if (nextTier !== vcCurrentTier) {
      vcCurrentTier = nextTier;
      const useShort = nextTier === 'micro';
      for (const entry of vcFaceEls.values()) {
        entry.centerBtn.textContent = useShort ? entry.shortText : entry.fullText;
      }
      setVcHoverRegion(null);
    }
  }
  updateOverlayStackOffsets();
}

function setMeasureModeEnabled(enabled: boolean): void {
  measureMode = enabled;
  if (measureMode && pinMode) {
    setPinModeEnabled(false);
  }
  btnMeasure.classList.toggle('active', measureMode);
  if (currentMode === '2d') {
    renderer3d.setMeasureMode(false, false);
    viewer2d.setMeasureMode(measureMode);
    if (!measureMode) {
      renderMeasureOverlayFrame(null);
      renderMeasureReticleSvg(null);
    }
    handleMeasurementUpdate(viewer2d.getMeasurementState());
  } else {
    viewer2d.setMeasureMode(false, false);
    renderer3d.setMeasureMode(measureMode);
    if (!measureMode) {
      renderMeasureOverlayFrame(null);
      renderMeasureReticleSvg(null);
    }
    handleMeasurementUpdate(renderer3d.getMeasurementState());
  }
}

function handleEscapeCascade(): void {
  // 1. Cancel active in-flight render (if cancellable)
  if (
    !spinner.classList.contains('hidden') &&
    btnCancelRender &&
    !btnCancelRender.classList.contains('hidden') &&
    !btnCancelRender.disabled
  ) {
    btnCancelRender.click();
    return;
  }
  // 2. Close open modals & popovers
  if (closeAllMenusAndModals()) {
    return;
  }
  // 3. Exit Pin mode
  if (pinMode) {
    setPinModeEnabled(false);
    showActionToast('Exited Pin mode');
    return;
  }
  // 4. Clear active measurement pick first, then exit Measure mode
  if (measureMode) {
    if (currentMeasurement.p1) {
      if (currentMode === '2d') viewer2d.clearMeasurement();
      else renderer3d.clearMeasurement();
      showActionToast('Cleared measurement');
    } else {
      setMeasureModeEnabled(false);
      showActionToast('Exited Measure mode');
    }
  }
}

function executeViewportShortcutAction(action: ViewportShortcutAction): void {
  switch (action.type) {
    case 'preset':
      snapCameraToPreset(action.preset, false);
      break;
    case 'fit':
      if (currentMode === '2d') {
        viewer2d.fitToView();
      } else {
        renderer3d.fitToModel();
      }
      showActionToast('Fit to model');
      break;
    case 'toggleProjection':
      toggleProjectionMode();
      break;
    case 'toggleGrid':
      toggleGridDisplay();
      break;
    case 'toggleAxes':
      toggleAxesDisplay();
      break;
    case 'toggleEdges':
      toggleWireframeDisplay();
      break;
    case 'toggleXRay':
      toggleXRayDisplay();
      break;
    case 'toggleMeasure':
      setMeasureModeEnabled(!measureMode);
      break;
    case 'toggleMeasureLoupe':
      if (!measureMode || currentMode !== '3d') break;
      applyMeasureVisualSettingsUpdate({ loupeEnabled: !measureVisualSettings.loupeEnabled });
      showActionToast(
        measureVisualSettings.loupeEnabled
          ? `Precision Loupe ON (${measureVisualSettings.loupeZoom.toFixed(1)}×)`
          : 'Precision Loupe OFF'
      );
      break;
    case 'cycleMeasureSubMode': {
      if (!measureMode || currentMode !== '3d') break;
      const nextMode = cycleMeasureSubMode(renderer3d.getMeasureSubMode());
      renderer3d.setMeasureSubMode(nextMode);
      const label =
        nextMode === 'wall' ? 'Wall Thickness' : nextMode === 'angle' ? '3-Pt Protractor' : '2-Point';
      showActionToast(`Measure: ${label}`);
      break;
    }
    case 'cycleMeasureAxis': {
      if (!measureMode) break;
      if (currentMode === '2d') {
        const nextAxis = cycleAxisLock(viewer2d.getMeasureAxisLock(), action.reverse, true);
        viewer2d.setMeasureAxisLock(nextAxis);
        showActionToast(`2D Axis Lock: ${nextAxis.toUpperCase()}`);
      } else if (renderer3d.getMeasureSubMode() === '2pt') {
        const nextAxis = cycleAxisLock(renderer3d.getMeasureAxisLock(), action.reverse, false);
        renderer3d.setMeasureAxisLock(nextAxis);
        showActionToast(`Axis Lock: ${nextAxis.toUpperCase()}`);
      }
      break;
    }
    case 'toggleSection':
      showActionToast('Slice Plane (S) — coming in Wave 2A #7');
      break;
    case 'toggleHelp':
      setShortcutsModalOpen(Boolean(shortcutsModal?.classList.contains('hidden')));
      break;
    case 'escape':
      handleEscapeCascade();
      break;
  }
}

function renderShortcutsModalGrid(): void {
  if (!shortcutsGrid) return;
  shortcutsGrid.textContent = '';
  const sections: Array<{ id: 'camera' | 'tools'; title: string }> = [
    { id: 'camera', title: 'Camera Views (3D)' },
    { id: 'tools', title: 'Display & Tools' },
  ];

  for (const sec of sections) {
    const col = document.createElement('div');
    const heading = document.createElement('h4');
    heading.className = 'sc-section-title';
    heading.textContent = sec.title;
    col.appendChild(heading);

    for (const item of VIEWPORT_SHORTCUT_CATALOG) {
      if (item.section !== sec.id) continue;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sc-row-btn';
      row.dataset.supports2d = String(item.supports2d);

      const lbl = document.createElement('span');
      lbl.textContent = item.label;
      row.appendChild(lbl);

      const keysWrap = document.createElement('span');
      keysWrap.className = 'sc-keys';
      for (const k of item.keys) {
        const kbd = document.createElement('kbd');
        kbd.className = 'display-kbd';
        kbd.textContent = k;
        keysWrap.appendChild(kbd);
      }
      row.appendChild(keysWrap);

      row.addEventListener('click', () => {
        if (item.action.type === 'toggleHelp' || item.action.type === 'escape') {
          setShortcutsModalOpen(false);
          return;
        }
        setShortcutsModalOpen(false);
        executeViewportShortcutAction(item.action);
        canvas3d.focus({ preventScroll: true });
      });
      col.appendChild(row);
    }
    shortcutsGrid.appendChild(col);
  }
  syncShortcutsModalState();
}

function syncShortcutsModalState(): void {
  if (!shortcutsGrid) return;
  const is2d = currentMode === '2d';
  shortcutsGrid.querySelectorAll<HTMLButtonElement>('.sc-row-btn').forEach((row) => {
    row.disabled = is2d && row.dataset.supports2d !== 'true';
  });
}

mountFusionViewCube();
renderShortcutsModalGrid();

// ViewCube pointer interaction: hover sync + drag-to-orbit (>3px) + click-to-snap (<=3px)
let vcDragState: {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  regionId: ViewCubeRegionId | null;
  faceId: ViewCubeFaceId | null;
} | null = null;

if (vcStage) {
  vcStage.addEventListener('pointermove', (e) => {
    if (vcDragState) {
      if (vcDragState.pointerId !== e.pointerId) return;
      const dx = e.clientX - vcDragState.lastX;
      const dy = e.clientY - vcDragState.lastY;
      vcDragState.lastX = e.clientX;
      vcDragState.lastY = e.clientY;
      if (
        !vcDragState.moved &&
        Math.hypot(e.clientX - vcDragState.startX, e.clientY - vcDragState.startY) > 3
      ) {
        vcDragState.moved = true;
        vcStage.classList.add('dragging');
        setVcHoverRegion(null);
      }
      if (vcDragState.moved) {
        renderer3d.orbitBy(dx * 0.011, dy * 0.011);
      }
      return;
    }
    const target = e.target as HTMLElement | null;
    const cell = target?.closest<HTMLButtonElement>('.vc-cell');
    if (!cell || !cell.dataset.region || !cell.dataset.face) {
      setVcHoverRegion(null);
      return;
    }
    const effective = vcResolveEffectiveRegion(
      cell.dataset.region as ViewCubeRegionId,
      cell.dataset.face as ViewCubeFaceId,
      vcCurrentTier
    );
    setVcHoverRegion(effective);
  });

  vcStage.addEventListener('pointerleave', () => {
    if (!vcDragState) setVcHoverRegion(null);
  });

  vcStage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.vc-home-btn, .vc-roll-btn')) return;
    e.stopPropagation();
    setVcContextMenuOpen(false);
    const cell = target?.closest<HTMLButtonElement>('.vc-cell');
    vcDragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      regionId: (cell?.dataset.region as ViewCubeRegionId | undefined) ?? null,
      faceId: (cell?.dataset.face as ViewCubeFaceId | undefined) ?? null,
    };
    vcStage.setPointerCapture(e.pointerId);
  });

  vcStage.addEventListener('pointerup', (e) => {
    if (!vcDragState || vcDragState.pointerId !== e.pointerId) return;
    const drag = vcDragState;
    vcDragState = null;
    vcStage.classList.remove('dragging');
    try {
      vcStage.releasePointerCapture(drag.pointerId);
    } catch {
      // Ignore pointer capture release errors
    }
    if (!drag.moved && drag.regionId && drag.faceId) {
      const effective = vcResolveEffectiveRegion(drag.regionId, drag.faceId, vcCurrentTier);
      snapCameraToRegion(effective, false);
      canvas3d.focus({ preventScroll: true });
    }
  });

  vcStage.addEventListener('pointercancel', (e) => {
    if (!vcDragState || vcDragState.pointerId !== e.pointerId) return;
    vcDragState = null;
    vcStage.classList.remove('dragging');
  });
}

vcHomeBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  snapCameraToPreset('iso', true);
  canvas3d.focus({ preventScroll: true });
});

vcRollCcw?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (currentMode !== '3d') return;
  const { theta, phi } = renderer3d.getCameraAngles();
  renderer3d.animateToAngles(vcComputePoleRollTarget(theta, phi, 'ccw'), phi, {
    fit: false,
    durationMs: 180,
  });
  showActionToast('Roll 90° CCW');
  canvas3d.focus({ preventScroll: true });
});

vcRollCw?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (currentMode !== '3d') return;
  const { theta, phi } = renderer3d.getCameraAngles();
  renderer3d.animateToAngles(vcComputePoleRollTarget(theta, phi, 'cw'), phi, {
    fit: false,
    durationMs: 180,
  });
  showActionToast('Roll 90° CW');
  canvas3d.focus({ preventScroll: true });
});

vcCaretBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setVcContextMenuOpen(Boolean(vcContextMenu?.classList.contains('hidden')));
});

vcMenuProj?.addEventListener('click', () => {
  setVcContextMenuOpen(false);
  toggleProjectionMode();
  canvas3d.focus({ preventScroll: true });
});

vcMenuFit?.addEventListener('click', () => {
  setVcContextMenuOpen(false);
  renderer3d.fitToModel();
  showActionToast('Fit to model');
  canvas3d.focus({ preventScroll: true });
});

vcMenuHome?.addEventListener('click', () => {
  setVcContextMenuOpen(false);
  snapCameraToPreset('iso', true);
  canvas3d.focus({ preventScroll: true });
});

vcMenuShortcuts?.addEventListener('click', () => {
  setVcContextMenuOpen(false);
  setShortcutsModalOpen(true);
});

btnView?.addEventListener('click', (e) => {
  e.stopPropagation();
  setViewPopoverOpen(Boolean(viewPopover?.classList.contains('hidden')));
});

document.querySelectorAll<HTMLButtonElement>('.preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset as CameraPreset | undefined;
    setViewPopoverOpen(false);
    if (preset && currentMode === '3d') {
      snapCameraToPreset(preset, false);
      canvas3d.focus({ preventScroll: true });
    }
  });
});

btnViewOrtho?.addEventListener('click', () => {
  setViewPopoverOpen(false);
  toggleProjectionMode();
  canvas3d.focus({ preventScroll: true });
});

btnViewShortcuts?.addEventListener('click', () => {
  setViewPopoverOpen(false);
  setShortcutsModalOpen(true);
});

btnShortcutsClose?.addEventListener('click', () => {
  setShortcutsModalOpen(false);
  canvas3d.focus({ preventScroll: true });
});

shortcutsModal?.addEventListener('pointerdown', (e) => {
  if (e.target === shortcutsModal) {
    setShortcutsModalOpen(false);
  }
});

btnFit.addEventListener('click', () => {
  if (currentMode === '2d') viewer2d.fitToView();
  else renderer3d.fitToModel();
});

function toggleGridDisplay(): void {
  if (currentMode !== '3d') return;
  showGrid = !showGrid;
  renderer3d.setShowGrid(showGrid);
  updateDisplayPopoverUi();
}

function toggleAxesDisplay(): void {
  if (currentMode !== '3d') return;
  showAxes = !showAxes;
  renderer3d.setShowAxes(showAxes);
  updateDisplayPopoverUi();
}

function toggleWireframeDisplay(): void {
  if (currentMode !== '3d') return;
  showWireframe = !showWireframe;
  renderer3d.setShowWireframe(showWireframe);
  updateDisplayPopoverUi();
}

function toggleXRayDisplay(): void {
  if (currentMode !== '3d') return;
  xrayMode = !xrayMode;
  renderer3d.setXRayMode(xrayMode);
  updateDisplayPopoverUi();
  syncSplitWipeUi();
  if (spatialPins.length > 0) {
    updatePinOverlayPositions(true);
  }
}

function setDisplayPopoverOpen(open: boolean): void {
  if (currentMode !== '3d') open = false;
  if (open) {
    setViewPopoverOpen(false);
    setVcContextMenuOpen(false);
  }
  displayPopover.classList.toggle('hidden', !open);
  btnDisplay.setAttribute('aria-expanded', String(open));
  updateDisplayPopoverUi();
}

btnDisplay.addEventListener('click', (e) => {
  e.stopPropagation();
  setDisplayPopoverOpen(displayPopover.classList.contains('hidden'));
});
btnGrid.addEventListener('click', () => toggleGridDisplay());
btnAxes.addEventListener('click', () => toggleAxesDisplay());
btnWireframe.addEventListener('click', () => toggleWireframeDisplay());
btnXRay.addEventListener('click', () => toggleXRayDisplay());

document.addEventListener('pointerdown', (e) => {
  if (!(e.target instanceof Node)) return;
  if (!displayPopover.classList.contains('hidden') && !displayMenuWrap.contains(e.target)) {
    setDisplayPopoverOpen(false);
  }
  if (viewPopover && !viewPopover.classList.contains('hidden') && viewMenuWrap && !viewMenuWrap.contains(e.target)) {
    setViewPopoverOpen(false);
  }
  if (
    vcContextMenu &&
    !vcContextMenu.classList.contains('hidden') &&
    viewcubeWidget &&
    !viewcubeWidget.contains(e.target)
  ) {
    setVcContextMenuOpen(false);
  }
});

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null;
  const isCanvasFocused =
    target === canvas3d || target === viewportContainer || target === document.body;
  const action = resolveViewportShortcut(
    {
      key: e.key,
      code: e.code,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      target: target
        ? { tagName: target.tagName, isContentEditable: target.isContentEditable }
        : null,
    },
    currentMode,
    { measureActive: measureMode, isCanvasFocused }
  );
  if (!action) return;
  e.preventDefault();
  executeViewportShortcutAction(action);
});

btnMeasure.addEventListener('click', () => {
  setMeasureModeEnabled(!measureMode);
});
btnMeasureClear.addEventListener('click', () => {
  if (currentMode === '2d') viewer2d.clearMeasurement();
  else renderer3d.clearMeasurement();
});

btnMeasMode2pt?.addEventListener('click', () => {
  renderer3d.setMeasureSubMode('2pt');
  canvas3d.focus({ preventScroll: true });
});
btnMeasModeWall?.addEventListener('click', () => {
  renderer3d.setMeasureSubMode('wall');
  canvas3d.focus({ preventScroll: true });
});
btnMeasModeAngle?.addEventListener('click', () => {
  renderer3d.setMeasureSubMode('angle');
  canvas3d.focus({ preventScroll: true });
});
btnMeasSnap?.addEventListener('click', () => {
  if (currentMode === '2d') {
    viewer2d.setMeasureSnapEnabled(!viewer2d.getMeasureSnapEnabled());
  } else {
    renderer3d.setMeasureSnapEnabled(!renderer3d.getMeasureSnapEnabled());
    canvas3d.focus({ preventScroll: true });
  }
});
btnMeasUnit?.addEventListener('click', () => {
  measureUnit = measureUnit === 'mm' ? 'in' : 'mm';
  renderer3d.setMeasureUnit(measureUnit);
  try {
    window.localStorage?.setItem('openscad.measureUnit', measureUnit);
  } catch {
    // Sandboxed opaque-origin iframe: keep in-memory preference only
  }
  handleMeasurementUpdate(currentMeasurement);
  canvas3d.focus({ preventScroll: true });
});
btnMeasCopy?.addEventListener('click', () => {
  if (currentMeasurement.mode === 'angle' && typeof currentMeasurement.angleDeg === 'number') {
    copyMeasurementText(`${currentMeasurement.angleDeg.toFixed(1)}°`);
    return;
  }
  const valMm = getDisplayedMeasurementValueMm(currentMeasurement);
  if (valMm !== null) {
    copyMeasurementText(formatMeasureLength(valMm, measureUnit));
  }
});
btnMeasKeep?.addEventListener('click', () => {
  keepActiveMeasurement();
  canvas3d.focus({ preventScroll: true });
});
measSavedToggle?.addEventListener('click', () => {
  savedListExpanded = !savedListExpanded;
  renderSavedMeasurementsList();
});
btnMeasSavedClear?.addEventListener('click', () => {
  clearAllKeptMeasurements();
  handleMeasurementUpdate(currentMeasurement);
});
measAxisBar?.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-axis]');
  const axis = btn?.dataset.axis as MeasureAxisLock | undefined;
  if (!axis) return;
  if (currentMode === '2d') {
    viewer2d.setMeasureAxisLock(axis);
  } else {
    renderer3d.setMeasureAxisLock(axis);
    canvas3d.focus({ preventScroll: true });
  }
});
btnMeasDelta?.addEventListener('click', () => {
  renderer3d.setShowDeltaGuides(!renderer3d.getShowDeltaGuides());
  handleMeasurementUpdate(currentMeasurement);
  canvas3d.focus({ preventScroll: true });
});
measCircleSpacing?.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-cspace]');
  const mode = btn?.dataset.cspace as CircleSpacingMode | undefined;
  if (!mode || btn?.disabled) return;
  circleSpacingMode = mode;
  handleMeasurementUpdate(currentMeasurement);
  canvas3d.focus({ preventScroll: true });
});
btnMeasLoupe?.addEventListener('click', () => {
  applyMeasureVisualSettingsUpdate({ loupeEnabled: !measureVisualSettings.loupeEnabled });
  canvas3d.focus({ preventScroll: true });
});
btnMeasOptions?.addEventListener('click', () => {
  measureOptionsOpen = !measureOptionsOpen;
  syncMeasureOptionsUi();
  updateOverlayStackOffsets();
});
measOptionsPanel?.addEventListener('click', (e) => {
  const filterBtn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-snap-filter]');
  if (filterBtn) {
    const key = filterBtn.dataset.snapFilter as keyof MeasureSnapFilters | undefined;
    if (key) {
      applyMeasureVisualSettingsUpdate({
        filters: { ...measureVisualSettings.filters, [key]: !measureVisualSettings.filters[key] },
      });
    }
    return;
  }
  const lwBtn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-lw-preset]');
  if (lwBtn) {
    const val = Number(lwBtn.dataset.lwPreset);
    if (Number.isFinite(val)) {
      applyMeasureVisualSettingsUpdate({ lineWidth: val });
    }
  }
});
measOptLw?.addEventListener('input', () => {
  const val = Number(measOptLw.value);
  if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ lineWidth: val });
});
measOptZoom?.addEventListener('input', () => {
  const val = Number(measOptZoom.value);
  if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ loupeZoom: val });
});
measOptProx?.addEventListener('input', () => {
  const val = Number(measOptProx.value);
  if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ proximityRadiusPx: val });
});
measOptDots?.addEventListener('input', () => {
  const val = Number(measOptDots.value);
  if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ baselineDotOpacity: val / 100 });
});
btnMeasFaceReveal?.addEventListener('click', () => {
  applyMeasureVisualSettingsUpdate({ faceAutoReveal: !measureVisualSettings.faceAutoReveal });
});
btnMeasTether?.addEventListener('click', () => {
  applyMeasureVisualSettingsUpdate({ showTether: !measureVisualSettings.showTether });
});
btnMeasAnglePlane?.addEventListener('click', () => {
  applyMeasureVisualSettingsUpdate({ showAnglePlane: !measureVisualSettings.showAnglePlane });
});

function syncActivePinNote(noteText: string): void {
  if (!selectedPinUid) return;
  const pin = spatialPins.find((p) => p.uid === selectedPinUid);
  if (!pin) return;
  pin.note = noteText;
  const tooltip = formatPinTooltip(pin);
  const targetEl = findPinOverlayElement('pin-target', pin.uid);
  const tagEl = findPinOverlayElement('pin-tag', pin.uid);
  if (targetEl) {
    targetEl.title = tooltip;
  }
  if (tagEl) {
    tagEl.title = tooltip;
    tagEl.classList.toggle('pin-tag-has-note', Boolean(pin.note.trim()));
  }
  schedulePersistPins();
}

btnPin.addEventListener('click', () => {
  if (currentMode === '2d') return;
  setPinModeEnabled(!pinMode);
});
btnPinsClear.addEventListener('click', () => clearAllPins());
pinPopover.addEventListener('pointerdown', (e) => e.stopPropagation());
btnPinCoordsToggle.addEventListener('click', () => {
  const hidden = pinPopoverTelemetry.classList.toggle('hidden');
  btnPinCoordsToggle.classList.toggle('active', !hidden);
  updatePinOverlayPositions(false);
});
document.querySelectorAll<HTMLButtonElement>('.pin-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const template = chip.dataset.template ?? chip.textContent?.trim() ?? '';
    if (!template) return;
    pinNoteInput.value = template;
    syncActivePinNote(template);
    pinNoteInput.focus();
    pinNoteInput.setSelectionRange(template.length, template.length);
  });
});
pinNoteInput.addEventListener('input', () => {
  syncActivePinNote(pinNoteInput.value);
});
pinNoteInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    if (canSendMessage) {
      void dispatchToAgent('message', btnPinSend);
    } else if (canUpdateModelContext) {
      void dispatchToAgent('attach', btnPinSend);
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closePinPopover();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    closePinPopover();
  }
});
btnPinDone.addEventListener('click', () => closePinPopover());
btnPinPopoverClose.addEventListener('click', () => closePinPopover());
btnPinSend.addEventListener('click', () => {
  if (canSendMessage) {
    void dispatchToAgent('message', btnPinSend);
  } else if (canUpdateModelContext) {
    void dispatchToAgent('attach', btnPinSend);
  }
});
btnPinDelete.addEventListener('click', () => {
  if (selectedPinUid) {
    deletePin(selectedPinUid);
  }
});

btnDiff.addEventListener('click', () => {
  if (renderer3d.isDiffMode() || viewer2d.isDiffMode()) {
    exitDiffMode(true);
  } else {
    void requestServerDiff();
  }
});
btnDiffClose.addEventListener('click', () => exitDiffMode(true));
document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.diffMode as DiffDisplayMode | undefined;
    if (mode === 'overlay' || mode === 'current' || mode === 'head') {
      setDiffUiMode(mode);
    }
  });
});

// Viewport Diff Mode Switcher & Live Split Wipe Curtain
btnDiffViewSplit?.addEventListener('click', () => setDiffViewStyle('split'));
btnDiffViewCsg?.addEventListener('click', () => setDiffViewStyle('csg'));
btnDiffXRay?.addEventListener('click', () => toggleXRayDisplay());
btnSplitRightToggle?.addEventListener('click', () => toggleSplitWipeRightMode());

if (splitCurtain) {
  splitCurtain.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    splitCurtainDragging = true;
    splitCurtain.classList.add('dragging');
    try {
      splitCurtain.setPointerCapture(e.pointerId);
    } catch {
      // Non-fatal in minimal DOM shims
    }
    updateSplitWipeRatioFromClientX(e.clientX);
  });

  splitCurtain.addEventListener('pointermove', (e) => {
    if (!splitCurtainDragging) return;
    e.preventDefault();
    e.stopPropagation();
    updateSplitWipeRatioFromClientX(e.clientX);
  });

  const endSplitCurtainDrag = (e: PointerEvent): void => {
    if (!splitCurtainDragging) return;
    splitCurtainDragging = false;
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
      splitWipeRatio = Math.max(0.05, splitWipeRatio - 0.05);
      syncSplitWipeUi();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      splitWipeRatio = Math.min(0.95, splitWipeRatio + 0.05);
      syncSplitWipeUi();
    }
  });
}

// Right-Side Design History Drawer Controls
btnHistory?.addEventListener('click', () => {
  setHistoryDrawerOpen(!historyDrawerOpen, true);
});
btnHistoryClose?.addEventListener('click', () => {
  setHistoryDrawerOpen(false, true);
});

btnHistoryStepOlder?.addEventListener('click', () => {
  const desc = getDisplayDescendingIterations();
  if (desc.length === 0) return;
  const { toDescIdx } = getSelectionDescIndices(timelineSelection, desc);
  const nextIdx = findNextDiffableDescIndex(desc, toDescIdx, 1);
  if (nextIdx === -1) return;
  const targetId = desc[nextIdx].id;
  commitTimelineSelection({ fromId: targetId, toId: targetId });
});

btnHistoryStepNewer?.addEventListener('click', () => {
  const desc = getDisplayDescendingIterations();
  if (desc.length === 0) return;
  const { toDescIdx } = getSelectionDescIndices(timelineSelection, desc);
  const nextIdx = findNextDiffableDescIndex(desc, toDescIdx, -1);
  if (nextIdx === -1) return;
  const targetId = desc[nextIdx].id;
  commitTimelineSelection({ fromId: targetId, toId: targetId });
});

btnTimelineCompareToggle?.addEventListener('click', () => {
  const desc = getDisplayDescendingIterations();
  if (desc.length < 2) return;
  const { toDescIdx, fromDescIdx } = getSelectionDescIndices(timelineSelection, desc);
  if (toDescIdx < fromDescIdx) {
    // Exit Compare Mode -> Single View on Target (B)
    const targetId = desc[toDescIdx]?.id;
    if (targetId) {
      commitTimelineSelection({ fromId: targetId, toId: targetId });
    }
    return;
  }
  // Enter Compare Mode -> strictly distinct A & B pair (toDescIdx < fromDescIdx)
  const pair = findDistinctComparePairForAnchor(desc, toDescIdx);
  if (!pair) return;
  commitTimelineSelection({
    fromId: desc[pair.fromDescIdx].id,
    toId: desc[pair.toDescIdx].id,
  });
});

// Diff layer chips, follow pill, restore, clear, vertical non-overlapping dual thumbs
document.querySelectorAll<HTMLButtonElement>('.timeline-layer-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const layer = chip.dataset.layer as keyof DiffLayerVisibility | undefined;
    if (!layer) return;
    diffLayerVisibility = {
      ...diffLayerVisibility,
      [layer]: !diffLayerVisibility[layer],
    };
    applyDiffLayerVisibilityUi();
  });
});

timelineFollowPill?.addEventListener('click', () => {
  const targetId = pendingNewIterationId || getLatestTimelineIteration()?.id;
  if (!targetId) return;
  pendingNewIterationId = null;
  restoreDriftPendingIterId = null;
  timelineSelection = { fromId: targetId, toId: targetId };
  renderTimelineBar(true);
  void loadIterationById(targetId, true);
});

btnTimelineRestore?.addEventListener('click', () => {
  void handleRestoreSelectedIteration();
});

btnTimelineClear?.addEventListener('click', () => {
  void handleClearInlineTimeline();
});

function bindTimelineThumbInteraction(
  thumbEl: HTMLButtonElement | null,
  which: 'from' | 'to'
): void {
  if (!thumbEl) return;

  thumbEl.addEventListener('pointerdown', (e) => {
    if (timelineIterations.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    timelineDraggingThumb = which;
    const { fromIdx, toIdx } = getNormalizedSelectionIndices(timelineSelection);
    timelineDragSelection = {
      fromId: timelineIterations[fromIdx]?.id ?? '',
      toId: timelineIterations[toIdx]?.id ?? '',
    };
    thumbEl.classList.add('dragging');
    timelineTrack?.classList.add('dragging');
    try {
      thumbEl.setPointerCapture(e.pointerId);
    } catch {
      // Non-fatal in minimal DOM shims
    }
  });

  thumbEl.addEventListener('pointermove', (e) => {
    if (timelineDraggingThumb !== which || !timelineDragSelection) return;
    const desc = getDisplayDescendingIterations();
    if (desc.length === 0) return;

    const { toDescIdx, fromDescIdx } = getSelectionDescIndices(timelineDragSelection, desc);
    const isCompareDrag = toDescIdx < fromDescIdx;

    let nextToDescIdx = toDescIdx;
    let nextFromDescIdx = fromDescIdx;
    if (isCompareDrag) {
      const candidate = findClosestCardDescIndex(e.clientY, false);
      if (candidate < 0) return;
      const clamped = clampVerticalCompareDragIndex(desc, candidate, toDescIdx, fromDescIdx, which);
      if (clamped < 0) return;
      if (which === 'to') {
        nextToDescIdx = clamped;
      } else {
        nextFromDescIdx = clamped;
      }
      // Strict invariant: A & B may NEVER occupy the same position
      if (nextToDescIdx >= nextFromDescIdx) {
        return;
      }
    } else {
      const candidate = findClosestCardDescIndex(e.clientY, true);
      if (candidate < 0) return;
      nextToDescIdx = candidate;
      nextFromDescIdx = candidate;
    }

    const nextFromId = desc[nextFromDescIdx]?.id ?? '';
    const nextToId = desc[nextToDescIdx]?.id ?? '';
    if (
      !nextFromId ||
      !nextToId ||
      (nextFromId === timelineDragSelection.fromId && nextToId === timelineDragSelection.toId)
    ) {
      return;
    }

    timelineDragSelection = { fromId: nextFromId, toId: nextToId };
    positionTimelineThumbsAndRange();
    updateHistoryReadouts(desc, nextToDescIdx, nextFromDescIdx);
    previewInstantDragOverlay(nextFromId, nextToId);
  });

  const endThumbDrag = (e: PointerEvent): void => {
    if (timelineDraggingThumb !== which) return;
    timelineDraggingThumb = null;
    thumbEl.classList.remove('dragging');
    timelineTrack?.classList.remove('dragging');
    try {
      if (thumbEl.hasPointerCapture(e.pointerId)) {
        thumbEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Non-fatal
    }
    const committed = timelineDragSelection;
    timelineDragSelection = null;
    if (committed && committed.fromId && committed.toId) {
      commitTimelineSelection(committed);
    } else {
      positionTimelineThumbsAndRange();
    }
  };

  thumbEl.addEventListener('pointerup', endThumbDrag);
  thumbEl.addEventListener('pointercancel', endThumbDrag);

  thumbEl.addEventListener('keydown', (e) => {
    const desc = getDisplayDescendingIterations();
    if (desc.length === 0) return;

    let candidate = -1;
    const { toDescIdx, fromDescIdx } = getSelectionDescIndices(timelineSelection, desc);
    const isCompare = toDescIdx < fromDescIdx;
    const curDesc = which === 'from' ? fromDescIdx : toDescIdx;

    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      candidate = findNextDiffableDescIndex(desc, curDesc, -1);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      candidate = findNextDiffableDescIndex(desc, curDesc, 1);
    } else if (e.key === 'Home') {
      candidate = desc.findIndex((it) => isDiffableIteration(it));
    } else if (e.key === 'End') {
      for (let i = desc.length - 1; i >= 0; i--) {
        if (isDiffableIteration(desc[i])) {
          candidate = i;
          break;
        }
      }
    } else {
      return;
    }

    e.preventDefault();
    if (candidate < 0) return;

    if (isCompare) {
      const clamped = clampVerticalCompareDragIndex(desc, candidate, toDescIdx, fromDescIdx, which);
      if (clamped < 0) return;
      const nextTo = which === 'to' ? clamped : toDescIdx;
      const nextFrom = which === 'from' ? clamped : fromDescIdx;
      if (nextTo >= nextFrom) return;
      commitTimelineSelection({ fromId: desc[nextFrom].id, toId: desc[nextTo].id });
    } else {
      const pickedId = desc[candidate].id;
      commitTimelineSelection({ fromId: pickedId, toId: pickedId });
    }
  });
}

bindTimelineThumbInteraction(timelineThumbFrom, 'from');
bindTimelineThumbInteraction(timelineThumbTo, 'to');

btnExportStl?.addEventListener('click', () => {
  void exportStlToWorkspace();
});

exportSelect.addEventListener('change', () => {
  const fmt = exportSelect.value as ExportFormat | '';
  exportSelect.value = '';
  if (fmt) void triggerExport(fmt);
});

btnCustomizer.addEventListener('click', () => {
  setCustomizerDrawerOpen(customizerDrawer.classList.contains('hidden'), 'user');
});
btnCustomizerReset.addEventListener('click', () => {
  if (isViewingHistoricalIteration()) return;
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  customizerOverrides = {};
  liveCustomizerOverrides = {};
  customizerSchemaKey = '';
  void requestServerRender(true);
});
btnCustomizerSave.addEventListener('click', async () => {
  if (isViewingHistoricalIteration()) return;
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  const overrideEntries = Object.entries(customizerOverrides);
  if (!canWriteFile || !currentFileUri || overrideEntries.length === 0) return;
  try {
    const updated = applyCustomizerValuesToSource(currentSourceCode, customizerOverrides);
    const customizerDesc = normalizeIterationDescription(
      `Customizer: ${overrideEntries
        .slice(0, 4)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ')}${overrideEntries.length > 4 ? ` +${overrideEntries.length - 4} more` : ''}`
    );
    await rpcRequest('com.google.antigravity/resources/write', {
      uri: currentFileUri,
      text: updated,
    });
    currentSourceCode = updated;
    customizerOverrides = {};
    liveCustomizerOverrides = {};
    customizerSchemaKey = '';
    await requestServerRender(true, 'customizer_save', customizerDesc);
  } catch (err) {
    renderConsoleLogs([], `Save failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});
btnConsole.addEventListener('click', () => {
  const hidden = consoleDrawer.classList.toggle('hidden');
  btnConsole.classList.toggle('active', !hidden);
  renderer3d.resize();
});
btnConsoleClear.addEventListener('click', () => {
  consoleBody.innerHTML = '';
  consoleBadge.classList.add('hidden');
});
btnConsoleClose.addEventListener('click', () => {
  consoleDrawer.classList.add('hidden');
  btnConsole.classList.remove('active');
  renderer3d.resize();
});

const resizeObserver = new ResizeObserver(() => {
  renderer3d.resize();
  renderKeptMeasurementPills();
  syncResponsiveViewportLayout();
  positionTimelineThumbsAndRange();
});
if (appEl) {
  resizeObserver.observe(appEl);
}
resizeObserver.observe(viewportContainer);
if (timelineTicksEl) {
  resizeObserver.observe(timelineTicksEl);
}

renderer3d.setMeasureUnit(measureUnit);
syncViewCubeModeUi();
syncResponsiveViewportLayout();
syncViewCubeTransform();

window.addEventListener('unload', () => {
  if (pinRaycastTimer) clearTimeout(pinRaycastTimer);
  if (pinLimitTimer) clearTimeout(pinLimitTimer);
  if (pinsSaveTimer) clearTimeout(pinsSaveTimer);
  if (customizerDebounce) clearTimeout(customizerDebounce);
  if (vcToastTimer) clearTimeout(vcToastTimer);
  viewerRpc.dispose();
  resizeObserver.disconnect();
  renderer3d.dispose();
  viewer2d.dispose();
});

// Support standalone HTML preview mode (generated for non-UI / CLI clients)
const preloadedPayload = (
  window as unknown as { __OPENSCAD_PRELOADED_PAYLOAD__?: RenderPayload }
).__OPENSCAD_PRELOADED_PAYLOAD__;

if (preloadedPayload && typeof preloadedPayload.ok === 'boolean') {
  isStandaloneMode = true;
  const prefersLight =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches;
  applyHostContext({ theme: prefersLight ? 'light' : 'dark' });
  btnRender.classList.add('hidden');
  btnSendAgent.classList.add('hidden');
  btnSendNewThread.classList.add('hidden');
  btnAttach.classList.add('hidden');
  btnCustomizer.classList.add('hidden');
  btnDiff.classList.add('hidden');
  // In standalone browser mode outside Antigravity's sandboxed iframe, local PNG download works
  exportSelect.classList.remove('hidden');
  exportSelect.disabled = false;
  exportSelect.title = 'Export PNG snapshot';
  for (const opt of Array.from(exportSelect.options)) {
    if (opt.value && opt.value !== 'png') {
      opt.hidden = true;
      opt.disabled = true;
    }
  }
  renderGeneration++;
  applyRenderResult(preloadedPayload, false, true);
} else {
  // Antigravity MCP App iframes sandbox downloads and lack a native save dialog, so hide export
  exportSelect.classList.add('hidden');
  exportSelect.disabled = true;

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
      isGlobalHostView =
        hostCtx.entrypoint === 'global' ||
        agyUi?.entrypoint === 'global' ||
        hostCtx.displayMode === 'global';

      canUpdateModelContext = Boolean(hostCaps.updateModelContext);
      const hostCapExtensions = (hostCaps.extensions ?? {}) as Record<string, unknown>;
      const hasMessageCap = Boolean(
        hostCaps.message ||
          hostCaps.sendMessage ||
          hostCaps['com.google.antigravity/message'] ||
          hostCapExtensions['com.google.antigravity/message']
      );
      canSendMessage = hasMessageCap;
      canSendNewThread = hasMessageCap;

      applyHostContext(hostCtx);
      updateAgentDispatchVisibility();
      rpcNotify('ui/notifications/initialized', {});
      rpcNotify('ui/notifications/size-changed', { height: 520 });
    } catch {
      // Allow standalone browser preview without MCP host
    }
  })();
}
