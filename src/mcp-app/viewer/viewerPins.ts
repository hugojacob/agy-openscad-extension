// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  classifyCardinalFace,
  computeBoundsOffsets,
  computeCalloutLeaderGeometry,
  computeIdlePinTagOffset,
  formatPinProvenanceTag,
  MAX_SPATIAL_PINS,
  projectWorldToScreen,
  type SpatialPin,
  type VisiblePinCallout,
} from '../../shared/spatialPins.ts';
import type { SurfacePickResult } from '../../webview/renderer3d.ts';
import { vdom } from './viewerDom.ts';
import {
  appendConsoleLog,
  getActiveIterationSummary,
  rpcRequest,
  updateDisplayPopoverUi,
  updatePinCardSendButton,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';

export function setPinModeEnabled(enabled: boolean): void {
  const effective = enabled && vstate.currentMode === '3d';
  if (effective && vstate.measureMode) {
    vstate.measureMode = false;
    vdom.btnMeasure.classList.remove('active');
    vruntime.renderer3d.setMeasureMode(false, false);
  }
  vstate.pinMode = effective;
  vdom.btnPin.classList.toggle('active', vstate.pinMode);
  vruntime.renderer3d.setPinMode(vstate.pinMode);
  updatePinHud();
}

export function updatePinBadgeAndButton(): void {
  const count = vstate.spatialPins.length;
  vdom.pinCountBadge.textContent = String(count);
  vdom.pinCountBadge.classList.toggle('hidden', count === 0);
  const is2d = vstate.currentMode === '2d';
  vdom.btnPin.disabled = is2d;
  vdom.btnPin.title = is2d
    ? '3D surface pins are unavailable in 2D SVG mode'
    : 'Click 3D surface to drop numbered annotation pins (#1–#8)';
  updateDisplayPopoverUi();
}

export function updatePinHud(): void {
  updatePinBadgeAndButton();
  updatePinCardSendButton();
  if (vstate.currentMode !== '3d') {
    vdom.hudPins.classList.add('hidden');
    vdom.viewportContainer.classList.remove('pins-visible');
    return;
  }

  const count = vstate.spatialPins.length;
  const hasPriorTurn = count > 0 && vstate.spatialPins.every((p) => p.priorTurn);
  const anyPriorTurn = vstate.spatialPins.some((p) => p.priorTurn);

  if (vstate.pinLimitNotice) {
    vdom.pinsStatusText.textContent = vstate.pinLimitNotice;
    vdom.hudPins.classList.toggle('hud-pins-prior', anyPriorTurn);
    vdom.btnPinsClear.classList.toggle('hidden', count === 0);
    vdom.hudPins.classList.remove('hidden');
    vdom.viewportContainer.classList.add('pins-visible');
    return;
  }

  if (count === 0) {
    if (vstate.pinMode) {
      vdom.pinsStatusText.textContent = `Pin mode — click 3D surface (0/${MAX_SPATIAL_PINS})`;
      vdom.hudPins.classList.remove('hud-pins-prior');
      vdom.btnPinsClear.classList.add('hidden');
      vdom.hudPins.classList.remove('hidden');
      vdom.viewportContainer.classList.add('pins-visible');
    } else {
      vdom.hudPins.classList.add('hidden');
      vdom.viewportContainer.classList.remove('pins-visible');
    }
    return;
  }

  vdom.btnPinsClear.classList.remove('hidden');
  vdom.hudPins.classList.toggle('hud-pins-prior', anyPriorTurn);
  if (hasPriorTurn) {
    vdom.pinsStatusText.textContent = `Prior turn (${count} pin${count === 1 ? '' : 's'})`;
  } else if (anyPriorTurn) {
    vdom.pinsStatusText.textContent = `${count}/${MAX_SPATIAL_PINS} pins (includes prior turn)`;
  } else {
    vdom.pinsStatusText.textContent =
      count === 1
        ? `1/${MAX_SPATIAL_PINS} pin (#1)`
        : `${count}/${MAX_SPATIAL_PINS} pins (#1–#${count})`;
  }
  vdom.hudPins.classList.remove('hidden');
  vdom.viewportContainer.classList.add('pins-visible');
}

export function createPinSvgNode(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export function appendDottedLeaderLine(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  accent: string,
  opacity: number,
  drawTerminalDot: boolean
): void {
  vdom.pinLeaderSvg.appendChild(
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
  vdom.pinLeaderSvg.appendChild(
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
    vdom.pinLeaderSvg.appendChild(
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

export function closePinPopover(): void {
  const hadSelected = vstate.selectedPinUid !== null;
  vstate.selectedPinUid = null;
  vdom.pinPopover.classList.add('hidden');
  vdom.pinOverlay.querySelectorAll('.pin-target-selected').forEach((el) => {
    el.classList.remove('pin-target-selected');
  });
  if (hadSelected && vstate.spatialPins.length > 0 && vstate.currentMode === '3d') {
    updatePinOverlayPositions(false);
  }
}

export function positionPinPopover(): { left: number; top: number; width: number; height: number } | null {
  if (!vstate.selectedPinUid || vdom.pinPopover.classList.contains('hidden')) {
    return null;
  }
  const pin = vstate.spatialPins.find((p) => p.uid === vstate.selectedPinUid);
  if (!pin || vstate.currentMode !== '3d') {
    closePinPopover();
    return null;
  }
  const { width, height } = vruntime.renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return null;

  const proj = projectWorldToScreen(pin.point, vruntime.renderer3d.getViewProjectionMatrix(), width, height);
  if (!proj.inView) {
    closePinPopover();
    return null;
  }

  const popW = vdom.pinPopover.offsetWidth || 274;
  const popH = vdom.pinPopover.offsetHeight || 175;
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
  vdom.pinPopover.style.left = `${roundedLeft}px`;
  vdom.pinPopover.style.top = `${roundedTop}px`;
  return { left: roundedLeft, top: roundedTop, width: popW, height: popH };
}

export function isPinVisibleInCurrentView(pin: SpatialPin): boolean {
  if (vstate.timelineIterations.length === 0 || !vstate.timelineSelection) {
    return true;
  }
  if (vstate.activeDiffRangeLabel) {
    if (pin.diffRangeLabel === vstate.activeDiffRangeLabel) {
      return true;
    }
    return (
      !pin.iterationId ||
      pin.iterationId === vstate.timelineSelection.toId ||
      pin.iterationId === vstate.timelineSelection.fromId
    );
  }
  if (!pin.iterationId) {
    return true;
  }
  return pin.iterationId === vstate.timelineSelection.toId;
}

export function getVisibleViewPins(): SpatialPin[] {
  return vstate.spatialPins.filter((p) => isPinVisibleInCurrentView(p));
}

export function schedulePersistPins(): void {
  if (vstate.isStandaloneMode || !vstate.currentModelKey) return;
  const modelKeyToSave = vstate.currentModelKey;
  if (vstate.historyLoadedViaFileOpen && !vstate.currentProjectId && !vstate.canMutateHistory) {
    if (!vstate.pinPersistNoticeModelKeys.has(modelKeyToSave)) {
      vstate.pinPersistNoticeModelKeys.add(modelKeyToSave);
      appendConsoleLog({
        severity: 'info',
        message: 'Pins kept active in this view; preview via agent to save pins to workspace.',
      });
    }
    return;
  }
  if (vstate.pinsSaveTimer) {
    clearTimeout(vstate.pinsSaveTimer);
  }
  const projectIdToSave = vstate.currentProjectId;
  const snapshot = vstate.spatialPins.map((p) => ({ ...p }));
  vstate.pinsSaveTimer = setTimeout(() => {
    vstate.pinsSaveTimer = undefined;
    void rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        action: 'save_pins',
        modelKey: modelKeyToSave,
        projectId: projectIdToSave ?? undefined,
        pins: snapshot,
      },
    })
      .then((res) => {
        const sc = res.structuredContent as { ok?: boolean } | undefined;
        if ((res.isError || sc?.ok === false) && !vstate.pinPersistNoticeModelKeys.has(modelKeyToSave)) {
          vstate.pinPersistNoticeModelKeys.add(modelKeyToSave);
          const content = Array.isArray(res.content) ? res.content : [];
          const firstText =
            content[0] && typeof (content[0] as { text?: unknown }).text === 'string'
              ? (content[0] as { text: string }).text
              : 'Pins kept active in this view; preview via agent to save pins to workspace.';
          appendConsoleLog({ severity: 'info', message: firstText });
        }
      })
      .catch(() => {
        // Non-fatal if host/server cannot persist pins right now
      });
  }, 220);
}

export function findPinOverlayElement(
  cls: 'pin-target' | 'pin-tag',
  uid: string
): HTMLButtonElement | null {
  const candidates = vdom.pinOverlay.querySelectorAll<HTMLButtonElement>(`.${cls}`);
  for (const el of candidates) {
    if (el.dataset.pinUid === uid) return el;
  }
  return null;
}

export function openPinPopover(uid: string): void {
  const pin = vstate.spatialPins.find((p) => p.uid === uid);
  if (!pin || vstate.currentMode !== '3d') return;
  vstate.selectedPinUid = uid;

  vdom.pinPopoverBadge.textContent = String(pin.number);
  vdom.pinPopoverBadge.classList.toggle('pin-popover-badge-prior', pin.priorTurn);
  const provTag = formatPinProvenanceTag(pin);
  const faceParts = [pin.faceLabel];
  if (provTag) faceParts.push(provTag);
  if (pin.priorTurn) faceParts.push('Prior turn');
  vdom.pinPopoverFace.textContent = faceParts.join(' · ');

  // Collapse raw coordinates by default so the floating card stays clean
  vdom.pinPopoverTelemetry.classList.add('hidden');
  vdom.btnPinCoordsToggle.classList.remove('active');

  const [x, y, z] = pin.point;
  const [nx, ny, nz] = pin.normal;
  vdom.pinPopoverCoords.textContent =
    `pos [${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}] mm · n [${nx.toFixed(2)}, ${ny.toFixed(2)}, ${nz.toFixed(2)}]`;
  if (pin.boundsOffsets) {
    const o = pin.boundsOffsets;
    vdom.pinPopoverBounds.textContent =
      `bounds: X +${o.fromMinX.toFixed(1)}/-${o.fromMaxX.toFixed(1)} · ` +
      `Y +${o.fromMinY.toFixed(1)}/-${o.fromMaxY.toFixed(1)} · ` +
      `Z +${o.fromMinZ.toFixed(1)}/-${o.fromMaxZ.toFixed(1)} mm`;
    vdom.pinPopoverBounds.classList.remove('hidden');
  } else {
    vdom.pinPopoverBounds.textContent = '';
    vdom.pinPopoverBounds.classList.add('hidden');
  }

  vdom.pinNoteInput.value = pin.note;
  updatePinCardSendButton();
  vdom.pinPopover.classList.remove('hidden');
  vdom.pinOverlay.querySelectorAll<HTMLButtonElement>('.pin-target').forEach((el) => {
    el.classList.toggle('pin-target-selected', el.dataset.pinUid === uid);
  });
  updatePinOverlayPositions(false);
  vdom.pinNoteInput.focus();
  vdom.pinNoteInput.setSelectionRange(vdom.pinNoteInput.value.length, vdom.pinNoteInput.value.length);
}

export function runPinIdleRaycastOcclusion(): void {
  const visiblePins = getVisibleViewPins();
  if (vstate.currentMode !== '3d' || visiblePins.length === 0) return;
  const xrayOn = vruntime.renderer3d.isXRayActive();
  for (const pin of visiblePins) {
    const occluded = xrayOn ? false : vruntime.renderer3d.isPointOccluded(pin.point, pin.normal, true);
    vstate.pinRaycastOcclusion.set(pin.uid, occluded);
  }
  vstate.isPinRaycastFresh = true;
  updatePinOverlayPositions(false);
}

export function schedulePinOcclusionRaycast(): void {
  vstate.isPinRaycastFresh = false;
  if (vstate.pinRaycastTimer) {
    clearTimeout(vstate.pinRaycastTimer);
  }
  vstate.pinRaycastTimer = setTimeout(() => {
    vstate.pinRaycastTimer = undefined;
    runPinIdleRaycastOcclusion();
  }, 120);
}

export function updatePinOverlayPositions(runImmediateRaycast = false): void {
  const visiblePins = getVisibleViewPins();
  if (vstate.currentMode !== '3d' || visiblePins.length === 0) {
    vdom.pinLeaderSvg.innerHTML = '';
    vdom.pinLeaderSvg.classList.add('hidden');
    vdom.pinOverlay.classList.add('hidden');
    if (vstate.selectedPinUid) closePinPopover();
    return;
  }

  vdom.pinLeaderSvg.classList.remove('hidden');
  vdom.pinOverlay.classList.remove('hidden');
  const { width, height } = vruntime.renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return;

  vdom.pinLeaderSvg.innerHTML = '';
  const viewProj = vruntime.renderer3d.getViewProjectionMatrix();
  const cardOpen = Boolean(vstate.selectedPinUid && !vdom.pinPopover.classList.contains('hidden'));
  const cardRect = cardOpen ? positionPinPopover() : null;
  const xrayOn = vruntime.renderer3d.isXRayActive();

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
      vstate.pinRaycastOcclusion.set(pin.uid, false);
    } else if (runImmediateRaycast) {
      occluded = vruntime.renderer3d.isPointOccluded(pin.point, pin.normal, true);
      vstate.pinRaycastOcclusion.set(pin.uid, occluded);
    } else if (vstate.isPinRaycastFresh && vstate.pinRaycastOcclusion.has(pin.uid)) {
      occluded = Boolean(vstate.pinRaycastOcclusion.get(pin.uid));
    } else {
      occluded = vruntime.renderer3d.isPointOccluded(pin.point, pin.normal, false);
    }

    targetEl.classList.toggle('pin-target-occluded', occluded);
    tagEl.classList.toggle('pin-tag-occluded', occluded);

    const accent = pin.priorTurn ? '#64748b' : '#f97316';
    const isActiveWithCard = Boolean(cardRect && pin.uid === vstate.selectedPinUid);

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
    vstate.isPinRaycastFresh = true;
  }
}

export function handleCameraChanged(): void {
  if (vstate.currentMode !== '3d') return;
  vhooks.syncViewCubeTransform();
  vhooks.renderKeptMeasurementPills();
  if (vstate.spatialPins.length === 0) return;
  updatePinOverlayPositions(false);
  schedulePinOcclusionRaycast();
}

export function formatPinTooltip(pin: SpatialPin): string {
  const provTag = formatPinProvenanceTag(pin);
  const label = provTag ? `#${pin.number} ${provTag}` : `#${pin.number}`;
  return pin.note.trim()
    ? `Pin ${label} (${pin.faceLabel}): ${pin.note.trim()}`
    : `Pin ${label} (${pin.faceLabel}) — click to add note`;
}

export function rebuildPinMarkers(): void {
  vdom.pinOverlay.innerHTML = '';
  const visiblePins = getVisibleViewPins();
  if (vstate.selectedPinUid && !visiblePins.some((p) => p.uid === vstate.selectedPinUid)) {
    vstate.selectedPinUid = null;
    vdom.pinPopover.classList.add('hidden');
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
    targetBtn.classList.toggle('pin-target-selected', pin.uid === vstate.selectedPinUid);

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
    vdom.pinOverlay.appendChild(targetBtn);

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
    vdom.pinOverlay.appendChild(tagBtn);
  }
  updatePinOverlayPositions(true);
  updatePinHud();
  vhooks.refreshTimelinePinDots();
}

export function renumberPins(): void {
  vstate.spatialPins.forEach((pin, idx) => {
    pin.number = idx + 1;
  });
}

export function deletePin(uid: string): void {
  vstate.spatialPins = vstate.spatialPins.filter((p) => p.uid !== uid);
  vstate.pinRaycastOcclusion.delete(uid);
  if (vstate.selectedPinUid === uid) {
    vstate.selectedPinUid = null;
    vdom.pinPopover.classList.add('hidden');
  }
  renumberPins();
  rebuildPinMarkers();
  schedulePersistPins();
}

export function clearAllPins(persist = true): void {
  vstate.spatialPins = [];
  vstate.pinRaycastOcclusion.clear();
  vstate.isPinRaycastFresh = false;
  if (vstate.pinRaycastTimer) {
    clearTimeout(vstate.pinRaycastTimer);
    vstate.pinRaycastTimer = undefined;
  }
  vstate.pinLimitNotice = null;
  if (vstate.pinLimitTimer) {
    clearTimeout(vstate.pinLimitTimer);
    vstate.pinLimitTimer = undefined;
  }
  vstate.selectedPinUid = null;
  vdom.pinPopover.classList.add('hidden');
  vdom.pinLeaderSvg.innerHTML = '';
  vdom.pinLeaderSvg.classList.add('hidden');
  vdom.pinOverlay.innerHTML = '';
  vdom.pinOverlay.classList.add('hidden');
  updatePinHud();
  vhooks.refreshTimelinePinDots();
  if (persist) {
    schedulePersistPins();
  }
}

export function transitionPinsToPriorTurn(): void {
  if (vstate.spatialPins.length === 0) return;
  for (const pin of vstate.spatialPins) {
    pin.priorTurn = true;
  }
  vstate.selectedPinUid = null;
  vdom.pinPopover.classList.add('hidden');
  rebuildPinMarkers();
  schedulePersistPins();
}

export function hydratePersistedPins(pins: SpatialPin[] | undefined): void {
  if (!Array.isArray(pins) || pins.length === 0) {
    return;
  }
  vstate.spatialPins = pins.slice(0, MAX_SPATIAL_PINS).map((p, idx) => {
    const uid = typeof p.uid === 'string' && p.uid.trim() ? p.uid : `pin_${++vstate.pinUidCounter}`;
    const numMatch = uid.match(/^pin_(\d+)$/);
    if (numMatch) {
      vstate.pinUidCounter = Math.max(vstate.pinUidCounter, Number(numMatch[1]));
    }
    return {
      ...p,
      uid,
      number: idx + 1,
    };
  });
  rebuildPinMarkers();
}

export function handleSurfacePick(hit: SurfacePickResult): void {
  if (vstate.currentMode !== '3d') return;
  if (vstate.spatialPins.length >= MAX_SPATIAL_PINS) {
    vstate.pinLimitNotice = `Max ${MAX_SPATIAL_PINS} pins reached — delete or clear to add more`;
    if (vstate.pinLimitTimer) clearTimeout(vstate.pinLimitTimer);
    vstate.pinLimitTimer = setTimeout(() => {
      vstate.pinLimitNotice = null;
      vstate.pinLimitTimer = undefined;
      updatePinHud();
    }, 2600);
    updatePinHud();
    return;
  }

  const uid = `pin_${++vstate.pinUidCounter}`;
  const isDiff = vruntime.renderer3d.isDiffMode();
  const activeIter = getActiveIterationSummary();
  const targetIter =
    isDiff && vstate.timelineSelection
      ? vstate.timelineIterations.find((it) => it.id === vstate.timelineSelection?.toId) ?? activeIter
      : activeIter;

  const pin: SpatialPin = {
    uid,
    number: vstate.spatialPins.length + 1,
    point: [hit.point[0], hit.point[1], hit.point[2]],
    normal: [hit.normal[0], hit.normal[1], hit.normal[2]],
    faceLabel: classifyCardinalFace(hit.normal),
    boundsOffsets: vstate.currentBounds ? computeBoundsOffsets(hit.point, vstate.currentBounds) : null,
    note: '',
    priorTurn: false,
    ...(targetIter
      ? {
          iterationId: targetIter.id,
          iterationIndex: targetIter.index,
          iterationLabel: targetIter.label,
        }
      : {}),
    ...(isDiff && vstate.activeDiffRangeLabel ? { diffRangeLabel: vstate.activeDiffRangeLabel } : {}),
    ...(isDiff && hit.diffRole ? { diffRole: hit.diffRole } : {}),
  };
  vstate.spatialPins.push(pin);
  vstate.pinRaycastOcclusion.set(uid, false);
  rebuildPinMarkers();
  schedulePersistPins();
  openPinPopover(uid);
}

export function collectVisiblePinCallouts(): VisiblePinCallout[] {
  const visiblePins = getVisibleViewPins();
  if (vstate.currentMode !== '3d' || visiblePins.length === 0) {
    return [];
  }
  const viewProj = vruntime.renderer3d.getViewProjectionMatrix();
  const xrayOn = vruntime.renderer3d.isXRayActive();
  const callouts: VisiblePinCallout[] = [];
  for (const pin of visiblePins) {
    const proj = projectWorldToScreen(pin.point, viewProj, 1, 1);
    if (!proj.inView) continue;
    const occluded = xrayOn ? false : vruntime.renderer3d.isPointOccluded(pin.point, pin.normal, true);
    vstate.pinRaycastOcclusion.set(pin.uid, occluded);
    if (occluded) continue;
    callouts.push({
      number: pin.number,
      normX: proj.x,
      normY: proj.y,
      priorTurn: pin.priorTurn,
    });
  }
  vstate.isPinRaycastFresh = true;
  return callouts;
}

export function syncPinsAfterRender(
  wasExternal: boolean,
  mode: '3d' | '2d',
  switchedModelByTimeline = false
): void {
  const nextIdentity =
    vstate.currentModelKey || vstate.currentProjectId || vstate.currentFileUri || vstate.currentDisplayName || 'model';
  const switchedModel =
    switchedModelByTimeline || (Boolean(vstate.lastModelIdentity) && nextIdentity !== vstate.lastModelIdentity);
  vstate.lastModelIdentity = nextIdentity;

  if (mode === '2d') {
    setPinModeEnabled(false);
    vdom.pinLeaderSvg.innerHTML = '';
    vdom.pinLeaderSvg.classList.add('hidden');
    vdom.pinOverlay.classList.add('hidden');
    closePinPopover();
    updatePinHud();
    return;
  }

  if (switchedModel) {
    // Timeline hydration may already have restored persistedPins for the new model
    if (vstate.spatialPins.length === 0) {
      clearAllPins(false);
    } else {
      rebuildPinMarkers();
    }
  } else if (wasExternal && vstate.spatialPins.length > 0) {
    transitionPinsToPriorTurn();
  } else if (vstate.spatialPins.length > 0) {
    rebuildPinMarkers();
  } else {
    updatePinHud();
  }
}

export function syncActivePinNote(noteText: string): void {
  if (!vstate.selectedPinUid) return;
  const pin = vstate.spatialPins.find((p) => p.uid === vstate.selectedPinUid);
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

export function bindPinEvents(): void {
  vdom.btnPin.addEventListener('click', () => {
    if (vstate.currentMode === '2d') return;
    setPinModeEnabled(!vstate.pinMode);
  });
  vdom.btnPinsClear.addEventListener('click', () => clearAllPins());
  vdom.pinPopover.addEventListener('pointerdown', (e) => e.stopPropagation());
  vdom.btnPinCoordsToggle.addEventListener('click', () => {
    const hidden = vdom.pinPopoverTelemetry.classList.toggle('hidden');
    vdom.btnPinCoordsToggle.classList.toggle('active', !hidden);
    updatePinOverlayPositions(false);
  });
  document.querySelectorAll<HTMLButtonElement>('.pin-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const template = chip.dataset.template ?? chip.textContent?.trim() ?? '';
      if (!template) return;
      vdom.pinNoteInput.value = template;
      syncActivePinNote(template);
      vdom.pinNoteInput.focus();
      vdom.pinNoteInput.setSelectionRange(template.length, template.length);
    });
  });
  vdom.pinNoteInput.addEventListener('input', () => {
    syncActivePinNote(vdom.pinNoteInput.value);
  });
  vdom.pinNoteInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (vstate.canSendMessage) {
        void vhooks.dispatchToAgent('message', vdom.btnPinSend);
      } else if (vstate.canUpdateModelContext) {
        void vhooks.dispatchToAgent('attach', vdom.btnPinSend);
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
  vdom.btnPinDone.addEventListener('click', () => closePinPopover());
  vdom.btnPinPopoverClose.addEventListener('click', () => closePinPopover());
  vdom.btnPinSend.addEventListener('click', () => {
    if (vstate.canSendMessage) {
      void vhooks.dispatchToAgent('message', vdom.btnPinSend);
    } else if (vstate.canUpdateModelContext) {
      void vhooks.dispatchToAgent('attach', vdom.btnPinSend);
    }
  });
  vdom.btnPinDelete.addEventListener('click', () => {
    if (vstate.selectedPinUid) {
      deletePin(vstate.selectedPinUid);
    }
  });
}
