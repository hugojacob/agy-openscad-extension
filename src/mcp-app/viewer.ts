// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  computeDiffStats,
  formatDiffHudStats,
  type DiffStats,
} from '../shared/geometryDiff.ts';
import { parseOffMesh } from '../shared/offParser.ts';
import { applyCustomizerValuesToSource } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CameraPreset,
  CustomizerParameter,
  DiffDisplayMode,
  ExportFormat,
  LogEntry,
} from '../shared/protocol.ts';
import {
  classifyCardinalFace,
  computeBoundsOffsets,
  computeCalloutLeaderGeometry,
  computeIdlePinTagOffset,
  formatSpatialPromptPayload,
  formatUserVisiblePinMessage,
  MAX_SPATIAL_PINS,
  projectWorldToScreen,
  SNAPSHOT_MAX_WIDTH,
  type SpatialPin,
  type VisiblePinCallout,
} from '../shared/spatialPins.ts';
import { resolveHostThemeCssVars } from '../shared/viewerTheme.ts';
import {
  Renderer3D,
  type MeasurementState,
  type SurfacePickResult,
} from '../webview/renderer3d.ts';
import { Viewer2D } from '../webview/viewer2d.ts';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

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
  mode?: '3d' | '2d';
  format?: 'off' | 'svg' | 'stl' | '3mf';
  displayName?: string;
  sourceCode?: string;
  projectId?: string;
  parameters?: CustomizerParameter[];
  overrides?: Record<string, number | boolean | string | number[]>;
  bounds?: BoundingBox;
  triangleCount?: number;
  diffStats?: DiffStats;
  logs?: LogEntry[];
  durationMs?: number;
  dataText?: string;
  headDataText?: string;
  dataBase64?: string;
  meshDeferred?: boolean;
  deferredMeshId?: string;
  headMeshDeferred?: boolean;
  deferredHeadMeshId?: string;
}

// Lightweight MCP Apps (io.modelcontextprotocol/ui) postMessage JSON-RPC 2.0 client
let rpcId = 0;
const pendingRpc = new Map<
  number,
  { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
>();

function rpcRequest(
  method: string,
  params: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}

function rpcNotify(method: string, params: Record<string, unknown> = {}): void {
  window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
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
const viewportContainer = document.getElementById('viewport-container') as HTMLDivElement;
const canvas3d = document.getElementById('canvas3d') as HTMLCanvasElement;
const viewer2dEl = document.getElementById('viewer2d') as HTMLDivElement;
const btnRender = document.getElementById('btn-render') as HTMLButtonElement;
const btnSendAgent = document.getElementById('btn-send-agent') as HTMLButtonElement;
const btnSendNewThread = document.getElementById('btn-send-new-thread') as HTMLButtonElement;
const btnAttach = document.getElementById('btn-attach') as HTMLButtonElement;
const btnFit = document.getElementById('btn-fit') as HTMLButtonElement;
const btnProj = document.getElementById('btn-proj') as HTMLButtonElement;
const displayMenuWrap = document.getElementById('display-menu-wrap') as HTMLDivElement;
const btnDisplay = document.getElementById('btn-display') as HTMLButtonElement;
const displayPopover = document.getElementById('display-popover') as HTMLDivElement;
const displayXRayDot = document.getElementById('display-xray-dot') as HTMLSpanElement;
const btnGrid = document.getElementById('btn-grid') as HTMLButtonElement;
const btnAxes = document.getElementById('btn-axes') as HTMLButtonElement;
const btnWireframe = document.getElementById('btn-wireframe') as HTMLButtonElement;
const btnXRay = document.getElementById('btn-xray') as HTMLButtonElement;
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
const hudDiff = document.getElementById('hud-diff') as HTMLDivElement;
const diffRefLabel = document.getElementById('diff-ref-label') as HTMLSpanElement;
const btnDiffClose = document.getElementById('btn-diff-close') as HTMLButtonElement;
const exportSelect = document.getElementById('export-select') as HTMLSelectElement;
const btnCustomizer = document.getElementById('btn-customizer') as HTMLButtonElement;
const btnConsole = document.getElementById('btn-console') as HTMLButtonElement;
const consoleBadge = document.getElementById('console-badge') as HTMLSpanElement;
const customizerDrawer = document.getElementById('customizer-drawer') as HTMLElement;
const customizerBody = document.getElementById('customizer-body') as HTMLDivElement;
const btnCustomizerReset = document.getElementById('btn-customizer-reset') as HTMLButtonElement;
const btnCustomizerSave = document.getElementById('btn-customizer-save') as HTMLButtonElement;
const consoleDrawer = document.getElementById('console-drawer') as HTMLElement;
const consoleBody = document.getElementById('console-body') as HTMLDivElement;
const btnConsoleClear = document.getElementById('btn-console-clear') as HTMLButtonElement;
const btnConsoleClose = document.getElementById('btn-console-close') as HTMLButtonElement;
const hudFile = document.getElementById('hud-file') as HTMLSpanElement;
const hudStats = document.getElementById('hud-stats') as HTMLSpanElement;
const hudMeasure = document.getElementById('hud-measure') as HTMLDivElement;
const measureText = document.getElementById('measure-text') as HTMLSpanElement;
const spinner = document.getElementById('spinner') as HTMLDivElement;
const spinnerText = document.getElementById('spinner-text') as HTMLSpanElement;
const btnCancelRender = document.getElementById('btn-cancel-render') as HTMLButtonElement | null;
const emptyState = document.getElementById('empty-state') as HTMLDivElement;
const emptyTitle = document.getElementById('empty-title') as HTMLHeadingElement;
const emptyMessage = document.getElementById('empty-message') as HTMLParagraphElement;

let currentMode: '3d' | '2d' = '3d';
let currentSourceCode = '';
let currentDisplayName = 'model.scad';
let currentFileUri: string | null = null;
let currentProjectId: string | null = null;
let currentBounds: BoundingBox | null = null;
let currentTriangleCount = 0;
let lastModelIdentity = '';
let activeDiffStats: DiffStats | null = null;
let activeDiffRef = 'HEAD';
let activeDiffMode: DiffDisplayMode = 'overlay';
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
let pinMode = false;
let spatialPins: SpatialPin[] = [];
let selectedPinUid: string | null = null;
let pinUidCounter = 0;
let pinRaycastOcclusion = new Map<string, boolean>();
let isPinRaycastFresh = false;
let pinRaycastTimer: ReturnType<typeof setTimeout> | undefined;
let pinLimitNotice: string | null = null;
let pinLimitTimer: ReturnType<typeof setTimeout> | undefined;
let customizerOverrides: Record<string, number | boolean | string | number[]> = {};
let customizerSchemaKey = '';
let customizerDebounce: ReturnType<typeof setTimeout> | undefined;

const renderer3d = new Renderer3D(canvas3d, handleMeasurementUpdate);
const viewer2d = new Viewer2D(viewer2dEl);

renderer3d.setOnSurfacePick(handleSurfacePick);
renderer3d.setOnCameraChange(handleCameraChanged);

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
    return;
  }

  if (count === 0) {
    if (pinMode) {
      pinsStatusText.textContent = `Pin mode — click 3D surface (0/${MAX_SPATIAL_PINS})`;
      hudPins.classList.remove('hud-pins-prior');
      btnPinsClear.classList.add('hidden');
      hudPins.classList.remove('hidden');
    } else {
      hudPins.classList.add('hidden');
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

function openPinPopover(uid: string): void {
  const pin = spatialPins.find((p) => p.uid === uid);
  if (!pin || currentMode !== '3d') return;
  selectedPinUid = uid;

  pinPopoverBadge.textContent = String(pin.number);
  pinPopoverBadge.classList.toggle('pin-popover-badge-prior', pin.priorTurn);
  pinPopoverFace.textContent = pin.priorTurn ? `${pin.faceLabel} · Prior turn` : pin.faceLabel;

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
  if (currentMode !== '3d' || spatialPins.length === 0) return;
  for (const pin of spatialPins) {
    const occluded = renderer3d.isPointOccluded(pin.point, pin.normal, true);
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
  if (currentMode !== '3d' || spatialPins.length === 0) {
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

  for (const pin of spatialPins) {
    const targetEl = pinOverlay.querySelector<HTMLButtonElement>(
      `.pin-target[data-pin-uid="${pin.uid}"]`
    );
    const tagEl = pinOverlay.querySelector<HTMLButtonElement>(
      `.pin-tag[data-pin-uid="${pin.uid}"]`
    );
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
    if (runImmediateRaycast) {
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
  if (spatialPins.length === 0 || currentMode !== '3d') return;
  updatePinOverlayPositions(false);
  schedulePinOcclusionRaycast();
}

function formatPinTooltip(pin: SpatialPin): string {
  return pin.note.trim()
    ? `Pin #${pin.number} (${pin.faceLabel}): ${pin.note.trim()}`
    : `Pin #${pin.number} (${pin.faceLabel}) — click to add note`;
}

function rebuildPinMarkers(): void {
  pinOverlay.innerHTML = '';
  for (const pin of spatialPins) {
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
}

function clearAllPins(): void {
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
}

function transitionPinsToPriorTurn(): void {
  if (spatialPins.length === 0) return;
  for (const pin of spatialPins) {
    pin.priorTurn = true;
  }
  selectedPinUid = null;
  pinPopover.classList.add('hidden');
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
  const pin: SpatialPin = {
    uid,
    number: spatialPins.length + 1,
    point: [hit.point[0], hit.point[1], hit.point[2]],
    normal: [hit.normal[0], hit.normal[1], hit.normal[2]],
    faceLabel: classifyCardinalFace(hit.normal),
    boundsOffsets: currentBounds ? computeBoundsOffsets(hit.point, currentBounds) : null,
    note: '',
    priorTurn: false,
  };
  spatialPins.push(pin);
  pinRaycastOcclusion.set(uid, false);
  rebuildPinMarkers();
  openPinPopover(uid);
}

function collectVisiblePinCallouts(): VisiblePinCallout[] {
  if (currentMode !== '3d' || spatialPins.length === 0) {
    return [];
  }
  const viewProj = renderer3d.getViewProjectionMatrix();
  const callouts: VisiblePinCallout[] = [];
  for (const pin of spatialPins) {
    const proj = projectWorldToScreen(pin.point, viewProj, 1, 1);
    if (!proj.inView) continue;
    const occluded = renderer3d.isPointOccluded(pin.point, pin.normal, true);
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

  const agyRes = hostCtx['com.google.antigravity/resources'] as { write?: boolean } | undefined;
  if (agyRes && typeof agyRes.write === 'boolean') {
    canWriteFile = agyRes.write;
    btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);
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
}

function handleMeasurementUpdate(state: MeasurementState): void {
  currentMeasurement = state;
  if (!measureMode && !state.p1) {
    hudMeasure.classList.add('hidden');
    return;
  }
  if (!measureMode && state.p1 && !state.p2) {
    hudMeasure.classList.add('hidden');
    return;
  }
  hudMeasure.classList.remove('hidden');
  if (!state.p1) {
    measureText.textContent = 'Click first point on mesh...';
  } else if (!state.p2 || state.distance === null) {
    const [x, y, z] = state.p1;
    measureText.textContent = `P1 (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}) — click second point...`;
  } else {
    const dx = Math.abs(state.p2[0] - state.p1[0]);
    const dy = Math.abs(state.p2[1] - state.p1[1]);
    const dz = Math.abs(state.p2[2] - state.p1[2]);
    measureText.textContent =
      `Distance: ${state.distance.toFixed(2)} mm  ` +
      `(ΔX ${dx.toFixed(2)}, ΔY ${dy.toFixed(2)}, ΔZ ${dz.toFixed(2)})`;
  }
}

function getSupersedeKey(prefix = 'render'): string {
  const identity = currentProjectId || currentFileUri || currentDisplayName || 'model';
  return `${prefix}:${identity}`;
}

function setSpinner(
  visible: boolean,
  text = 'Rendering with OpenSCAD WASM...',
  cancellable = false
): void {
  spinnerText.textContent = text;
  spinner.classList.toggle('hidden', !visible);
  btnRender.disabled = visible;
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
}

function hideEmptyState(): void {
  emptyState.classList.add('hidden');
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

function renderCustomizerUI(parameters: CustomizerParameter[]): void {
  customizerBody.innerHTML = '';
  btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);

  if (parameters.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No top-level Customizer parameters found in this .scad file.';
    customizerBody.appendChild(p);
    return;
  }

  const bySection = new Map<string, CustomizerParameter[]>();
  for (const param of parameters) {
    const arr = bySection.get(param.section) ?? [];
    arr.push(param);
    bySection.set(param.section, arr);
  }

  const scheduleRender = (): void => {
    if (customizerDebounce) clearTimeout(customizerDebounce);
    customizerDebounce = setTimeout(() => {
      customizerDebounce = undefined;
      void requestServerRender(true);
    }, 250);
  };

  for (const [section, list] of bySection.entries()) {
    const secEl = document.createElement('div');
    secEl.className = 'param-section';
    const title = document.createElement('div');
    title.className = 'param-section-title';
    title.textContent = section;
    secEl.appendChild(title);

    for (const param of list) {
      const val = Object.prototype.hasOwnProperty.call(customizerOverrides, param.name)
        ? customizerOverrides[param.name]
        : param.value;

      const field = document.createElement('div');
      field.className = 'param-field';
      const labelRow = document.createElement('div');
      labelRow.className = 'param-label-row';
      const label = document.createElement('label');
      label.textContent = param.name;
      if (param.description) label.title = param.description;
      labelRow.appendChild(label);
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
        for (const opt of param.options) {
          const optEl = document.createElement('option');
          optEl.value = String(opt.value);
          optEl.textContent = opt.label;
          if (String(val) === String(opt.value)) optEl.selected = true;
          select.appendChild(optEl);
        }
        select.addEventListener('change', () => {
          const matched = param.options?.find((o) => String(o.value) === select.value);
          customizerOverrides[param.name] = matched ? matched.value : select.value;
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
          scheduleRender();
        });
        field.appendChild(input);
      }

      secEl.appendChild(field);
    }

    customizerBody.appendChild(secEl);
  }
}

let pendingExternalPinTransition = false;

function syncPinsAfterRender(wasExternal: boolean, mode: '3d' | '2d'): void {
  const nextIdentity = currentProjectId || currentFileUri || currentDisplayName || 'model';
  const switchedModel = Boolean(lastModelIdentity) && nextIdentity !== lastModelIdentity;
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
    clearAllPins();
  } else if (wasExternal && spatialPins.length > 0) {
    transitionPinsToPriorTurn();
  } else if (spatialPins.length > 0) {
    updatePinOverlayPositions(true);
    updatePinHud();
  } else {
    updatePinHud();
  }
}

function applyRenderResult(
  payload: RenderPayload,
  preserveCamera: boolean,
  isExternalToolResult = false
): void {
  setSpinner(false);
  if (isExternalToolResult) {
    pendingExternalPinTransition = true;
  }
  if (payload.displayName) {
    currentDisplayName = payload.displayName;
    hudFile.textContent = currentDisplayName;
  }
  if (typeof payload.sourceCode === 'string') {
    currentSourceCode = payload.sourceCode;
  }
  if (isExternalToolResult) {
    currentFileUri = null;
    currentProjectId = payload.projectId ?? null;
    if (customizerDebounce) {
      clearTimeout(customizerDebounce);
      customizerDebounce = undefined;
    }
    customizerOverrides = { ...(payload.overrides ?? {}) };
    customizerSchemaKey = '';
  } else if (payload.projectId !== undefined) {
    currentProjectId = payload.projectId;
  }

  btnDiff.classList.toggle('hidden', isStandaloneMode || !currentProjectId);

  if (payload.parameters) {
    const key = JSON.stringify({
      name: currentDisplayName,
      proj: currentProjectId,
      params: payload.parameters,
    });
    if (key !== customizerSchemaKey) {
      customizerSchemaKey = key;
      renderCustomizerUI(payload.parameters);
    }
  }

  renderConsoleLogs(payload.logs ?? [], payload.error);

  if (payload.empty) {
    pendingExternalPinTransition = false;
    exitDiffMode(false);
    clearAllPins();
    setPinModeEnabled(false);
    hudFile.textContent = 'OpenSCAD Preview';
    hudStats.textContent = 'No file selected';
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

  if (!payload.ok) {
    pendingExternalPinTransition = false;
    exitDiffMode(false);
    hudStats.textContent = payload.timedOut
      ? `Timed out (${Math.round(payload.durationMs ?? 0)} ms)`
      : `Error (${Math.round(payload.durationMs ?? 0)} ms)`;
    showEmptyState(
      payload.timedOut
        ? 'Render Timed Out'
        : payload.isDiff
          ? 'Diff Unavailable'
          : 'Render Failed',
      payload.error || 'OpenSCAD render failed.'
    );
    return;
  }

  if (payload.meshDeferred || (payload.isDiff && payload.headMeshDeferred)) {
    void fetchDeferredMesh(payload, preserveCamera);
    return;
  }

  const wasExternal = pendingExternalPinTransition;
  pendingExternalPinTransition = false;

  hideEmptyState();
  if (payload.isDiff && payload.dataText && payload.headDataText) {
    currentMode = '3d';
    viewer2dEl.classList.add('hidden');
    canvas3d.classList.remove('hidden');
    try {
      const currentMesh = parseOffMesh(payload.dataText);
      const headMesh = parseOffMesh(payload.headDataText);
      activeDiffStats = computeDiffStats(currentMesh, headMesh);
      activeDiffRef = payload.headRef || 'HEAD';
      activeDiffMode = 'overlay';
      currentBounds = activeDiffStats.combinedBounds;
      currentTriangleCount = currentMesh.triangleCount;
      hudFile.textContent = `${currentDisplayName} (Diff vs ${activeDiffRef})`;
      diffRefLabel.textContent = activeDiffRef;
      renderer3d.resize();
      renderer3d.setDiffMeshes(currentMesh, headMesh, preserveCamera, 'overlay');
      hudDiff.classList.remove('hidden');
      btnDiff.classList.add('active');
      setDiffUiMode('overlay');
      syncPinsAfterRender(wasExternal, '3d');
      if (!isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 520 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  exitDiffMode(false);
  const cachedSuffix = payload.cacheHit ? ' (cached)' : '';
  if (payload.mode === '2d' && payload.dataText) {
    currentMode = '2d';
    currentBounds = null;
    currentTriangleCount = 0;
    canvas3d.classList.add('hidden');
    viewer2dEl.classList.remove('hidden');
    try {
      viewer2d.setSvg(payload.dataText, preserveCamera);
      hudStats.textContent = `2D SVG · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      syncPinsAfterRender(wasExternal, '2d');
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
      renderer3d.setMesh(mesh, preserveCamera);
      const [sx, sy, sz] = mesh.bounds.size;
      hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${mesh.triangleCount.toLocaleString()} tris · ${Math.round(payload.durationMs ?? 0)} ms${cachedSuffix}`;
      syncPinsAfterRender(wasExternal, '3d');
      if (!isStandaloneMode) {
        rpcNotify('ui/notifications/size-changed', { height: 520 });
      }
    } catch (err) {
      showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
    }
  }
}

function setDiffUiMode(mode: DiffDisplayMode): void {
  activeDiffMode = mode;
  document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.diffMode === mode);
  });
  renderer3d.setDiffDisplayMode(mode);
  if (activeDiffStats) {
    hudStats.textContent = formatDiffHudStats(activeDiffStats, mode, activeDiffRef);
  }
}

function exitDiffMode(restoreNormal = true): void {
  activeDiffStats = null;
  hudDiff.classList.add('hidden');
  btnDiff.classList.remove('active');
  if (restoreNormal) {
    renderer3d.clearDiffMode();
    hudFile.textContent = currentDisplayName;
    if (currentBounds) {
      const [sx, sy, sz] = currentBounds.size;
      hudStats.textContent =
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
        `${currentTriangleCount.toLocaleString()} tris`;
    }
  }
}

async function requestServerDiff(): Promise<void> {
  if (!currentProjectId) return;
  const gen = ++renderGeneration;
  const reqKey = `diff_${gen}`;
  activeRequestKey = reqKey;
  setSpinner(true, `Diffing ${currentDisplayName} vs HEAD...`, true);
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
      applyRenderResult(sc, false);
    } else {
      setSpinner(false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    setSpinner(false);
    showEmptyState('Diff Error', err instanceof Error ? err.message : String(err));
  }
}

async function fetchDeferredMesh(
  originPayload: RenderPayload,
  preserveCamera: boolean
): Promise<void> {
  const gen = ++renderGeneration;
  if (originPayload.isDiff && originPayload.deferredMeshId && originPayload.deferredHeadMeshId) {
    setSpinner(true, 'Loading full diff geometry...');
    try {
      const [curRes, headRes] = await Promise.all([
        rpcRequest('tools/call', {
          name: 'render_scad',
          arguments: { deferredMeshId: originPayload.deferredMeshId },
        }),
        rpcRequest('tools/call', {
          name: 'render_scad',
          arguments: { deferredMeshId: originPayload.deferredHeadMeshId },
        }),
      ]);
      if (gen !== renderGeneration) return;
      const curSc = curRes.structuredContent as RenderPayload | undefined;
      const headSc = headRes.structuredContent as RenderPayload | undefined;
      if (curSc?.ok && curSc.dataText && headSc?.ok && headSc.dataText) {
        applyRenderResult(
          {
            ...originPayload,
            meshDeferred: false,
            headMeshDeferred: false,
            dataText: curSc.dataText,
            headDataText: headSc.dataText,
          },
          preserveCamera
        );
        return;
      }
    } catch {
      if (gen !== renderGeneration) return;
    }
    await requestServerDiff();
    return;
  }

  if (originPayload.deferredMeshId) {
    setSpinner(true, 'Loading full geometry...');
    try {
      const res = await rpcRequest('tools/call', {
        name: 'render_scad',
        arguments: { deferredMeshId: originPayload.deferredMeshId },
      });
      if (gen !== renderGeneration) return;
      const sc = res.structuredContent as RenderPayload | undefined;
      if (sc?.ok && sc.dataText) {
        // Merge cached geometry back onto originPayload so logs, durationMs, and parameters are preserved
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
  await requestServerRender(preserveCamera);
}

function buildRenderArgs(exportFormat?: 'off' | 'stl' | '3mf' | 'svg'): Record<string, unknown> {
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
  return args;
}

async function requestServerRender(preserveCamera: boolean): Promise<void> {
  if (!currentProjectId && !currentSourceCode) return;
  const gen = ++renderGeneration;
  const reqKey = `req_${gen}`;
  activeRequestKey = reqKey;
  setSpinner(true, `Rendering ${currentDisplayName}...`, true);
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        ...buildRenderArgs(),
        requestKey: reqKey,
        supersedeKey: getSupersedeKey('render'),
      },
    });
    if (gen !== renderGeneration) return;
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, preserveCamera);
    } else {
      setSpinner(false);
    }
  } catch (err) {
    if (gen !== renderGeneration) return;
    setSpinner(false);
    showEmptyState('Render Error', err instanceof Error ? err.message : String(err));
  }
}

async function triggerExport(format: ExportFormat): Promise<void> {
  const baseName = currentDisplayName.replace(/\.scad$/i, '');
  if (format === 'png') {
    try {
      const b64 =
        currentMode === '2d'
          ? await viewer2d.capturePngBase64(SNAPSHOT_MAX_WIDTH)
          : spatialPins.length > 0
            ? renderer3d.captureAnnotatedPngBase64(collectVisiblePinCallouts(), SNAPSHOT_MAX_WIDTH)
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
        : renderer3d.captureAnnotatedPngBase64(collectVisiblePinCallouts(), SNAPSHOT_MAX_WIDTH);
    pngBase64 = captured || null;
  } catch {
    // Gracefully fall back to text-only dispatch (e.g. when 2D sandbox CSP blocks blob rasterization)
    return { pngBase64: null, snapshotPath: null };
  }

  if (!pngBase64) {
    return { pngBase64: null, snapshotPath: null };
  }

  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'save_snapshot',
        projectId: currentProjectId ?? undefined,
        displayName: currentDisplayName,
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
    const { pngBase64, snapshotPath } = await captureAndSaveSnapshot();
    const fullTelemetryText = formatSpatialPromptPayload({
      displayName: currentDisplayName,
      mode: currentMode,
      bounds: currentBounds,
      triangleCount: currentTriangleCount,
      cameraPose: currentMode === '3d' ? renderer3d.getCameraPoseSummary() : null,
      pins: spatialPins,
      overrides: customizerOverrides,
      measurement: currentMeasurement,
      xrayMode: currentMode === '3d' && renderer3d.isXRayActive(),
      snapshotPath,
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
      // Step 1: Silently inject full CAD telemetry into hidden model context so the user's
      // chat bubble stays clean while the agent receives exact coordinates, normals, and bounds.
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
        measurement: currentMeasurement,
        snapshotPath,
        includeSnapshotPathFallback: false,
      });
      const cleanFallbackText = formatUserVisiblePinMessage({
        displayName: currentDisplayName,
        pins: spatialPins,
        measurement: currentMeasurement,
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
  currentDisplayName = name;
  clearAllPins();
  lastModelIdentity = resourceUri;
  hudFile.textContent = name;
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
    customizerSchemaKey = '';
    await requestServerRender(false);
  } catch (err) {
    if (gen !== renderGeneration) return;
    setSpinner(false);
    showEmptyState('Failed to Open File', err instanceof Error ? err.message : String(err));
  }
}

// Toolbar bindings
btnRender.addEventListener('click', () => void requestServerRender(true));
btnCancelRender?.addEventListener('click', () => {
  const keyToCancel = activeRequestKey;
  renderGeneration++;
  setSpinner(false);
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

document.querySelectorAll<HTMLButtonElement>('.preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset as CameraPreset | undefined;
    if (preset && currentMode === '3d') renderer3d.setCameraPreset(preset);
  });
});
btnFit.addEventListener('click', () => {
  if (currentMode === '2d') viewer2d.fitToView();
  else renderer3d.fitToModel();
});
btnProj.addEventListener('click', () => {
  const next = renderer3d.getProjection() === 'perspective' ? 'orthographic' : 'perspective';
  renderer3d.setProjection(next);
  btnProj.textContent = next === 'orthographic' ? 'Ortho' : 'Persp';
  btnProj.classList.toggle('active', next === 'orthographic');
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
}

function setDisplayPopoverOpen(open: boolean): void {
  if (currentMode !== '3d') open = false;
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
  if (
    !displayPopover.classList.contains('hidden') &&
    e.target instanceof Node &&
    !displayMenuWrap.contains(e.target)
  ) {
    setDisplayPopoverOpen(false);
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !displayPopover.classList.contains('hidden')) {
    setDisplayPopoverOpen(false);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || currentMode !== '3d') return;
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  if (key === 'g') {
    e.preventDefault();
    toggleGridDisplay();
  } else if (key === 'a') {
    e.preventDefault();
    toggleAxesDisplay();
  } else if (key === 'e') {
    e.preventDefault();
    toggleWireframeDisplay();
  } else if (key === 'x') {
    e.preventDefault();
    toggleXRayDisplay();
  }
});
btnMeasure.addEventListener('click', () => {
  measureMode = !measureMode;
  if (measureMode && pinMode) {
    setPinModeEnabled(false);
  }
  btnMeasure.classList.toggle('active', measureMode);
  renderer3d.setMeasureMode(measureMode);
  handleMeasurementUpdate({ p1: null, p2: null, distance: null });
});
btnMeasureClear.addEventListener('click', () => renderer3d.clearMeasurement());

function syncActivePinNote(noteText: string): void {
  if (!selectedPinUid) return;
  const pin = spatialPins.find((p) => p.uid === selectedPinUid);
  if (!pin) return;
  pin.note = noteText;
  const tooltip = formatPinTooltip(pin);
  const targetEl = pinOverlay.querySelector<HTMLButtonElement>(
    `.pin-target[data-pin-uid="${pin.uid}"]`
  );
  const tagEl = pinOverlay.querySelector<HTMLButtonElement>(
    `.pin-tag[data-pin-uid="${pin.uid}"]`
  );
  if (targetEl) {
    targetEl.title = tooltip;
  }
  if (tagEl) {
    tagEl.title = tooltip;
    tagEl.classList.toggle('pin-tag-has-note', Boolean(pin.note.trim()));
  }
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
  if (renderer3d.isDiffMode()) {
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

exportSelect.addEventListener('change', () => {
  const fmt = exportSelect.value as ExportFormat | '';
  exportSelect.value = '';
  if (fmt) void triggerExport(fmt);
});

btnCustomizer.addEventListener('click', () => {
  const hidden = customizerDrawer.classList.toggle('hidden');
  btnCustomizer.classList.toggle('active', !hidden);
  renderer3d.resize();
});
btnCustomizerReset.addEventListener('click', () => {
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  customizerOverrides = {};
  customizerSchemaKey = '';
  void requestServerRender(true);
});
btnCustomizerSave.addEventListener('click', async () => {
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  if (!canWriteFile || !currentFileUri || Object.keys(customizerOverrides).length === 0) return;
  try {
    const updated = applyCustomizerValuesToSource(currentSourceCode, customizerOverrides);
    await rpcRequest('com.google.antigravity/resources/write', {
      uri: currentFileUri,
      text: updated,
    });
    currentSourceCode = updated;
    customizerOverrides = {};
    customizerSchemaKey = '';
    await requestServerRender(true);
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

// Listen for MCP Apps host JSON-RPC messages (strictly from window.parent)
window.addEventListener('message', (event: MessageEvent<JsonRpcMessage>) => {
  if (event.source !== window.parent) return;
  const msg = event.data;
  if (!msg || msg.jsonrpc !== '2.0') return;

  if (msg.id !== undefined && pendingRpc.has(msg.id)) {
    const entry = pendingRpc.get(msg.id)!;
    pendingRpc.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result ?? {});
    return;
  }

  if (msg.method === 'ui/notifications/host-context-changed' && msg.params) {
    applyHostContext(msg.params);
  } else if (msg.method === 'ui/notifications/tool-input') {
    const args = (msg.params?.arguments ?? msg.params ?? {}) as Record<string, unknown>;
    const file = args.file as { name?: string; resourceUri?: string } | undefined;
    if (file?.resourceUri) {
      void loadAntigravityFile(file.name || 'model.scad', file.resourceUri);
    }
  } else if (msg.method === 'ui/notifications/tool-result') {
    const rawParams = msg.params as Record<string, unknown> | undefined;
    const nestedResult = rawParams?.result as Record<string, unknown> | undefined;
    const sc = (rawParams?.structuredContent ??
      nestedResult?.structuredContent ??
      rawParams) as RenderPayload | undefined;
    if (sc && typeof sc.ok === 'boolean') {
      renderGeneration++;
      applyRenderResult(sc, false, true);
    }
  }
});

const resizeObserver = new ResizeObserver(() => renderer3d.resize());
resizeObserver.observe(viewportContainer);

window.addEventListener('unload', () => {
  if (pinRaycastTimer) clearTimeout(pinRaycastTimer);
  if (pinLimitTimer) clearTimeout(pinLimitTimer);
  resizeObserver.disconnect();
  renderer3d.dispose();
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
        appInfo: { name: 'openscad-preview', version: '1.3.0' },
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
