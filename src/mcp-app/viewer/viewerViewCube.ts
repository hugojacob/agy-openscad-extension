// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { cycleAxisLock, cycleMeasureSubMode } from '../../shared/cadMeasure.ts';
import type { CameraPreset } from '../../shared/protocol.ts';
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
} from '../../shared/viewCube.ts';
import {
  resolveViewportShortcut,
  VIEWPORT_SHORTCUT_CATALOG,
  type ViewportShortcutAction,
} from '../../shared/viewportShortcuts.ts';
import { vdom } from './viewerDom.ts';
import {
  showActionToast,
  syncSplitWipeUi,
  updateDisplayPopoverUi,
  updateOverlayStackOffsets,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';

export function syncProjectionControls(): void {
  const isOrtho = vruntime.renderer3d.getProjection() === 'orthographic';
  if (vdom.btnViewOrtho) {
    vdom.btnViewOrtho.classList.toggle('active', isOrtho);
    vdom.btnViewOrtho.setAttribute('aria-checked', String(isOrtho));
  }
  if (vdom.vcMenuProj) {
    vdom.vcMenuProj.classList.toggle('active', isOrtho);
    vdom.vcMenuProj.setAttribute('aria-checked', String(isOrtho));
  }
  if (vdom.vcProjLabel) {
    vdom.vcProjLabel.textContent = isOrtho ? 'ORTHO' : 'PERSP';
  }
  if (vdom.viewcubeWidget) {
    vdom.viewcubeWidget.classList.toggle('is-ortho', isOrtho);
  }
}

export function toggleProjectionMode(): void {
  if (vstate.currentMode !== '3d') return;
  const next = vruntime.renderer3d.getProjection() === 'perspective' ? 'orthographic' : 'perspective';
  vruntime.renderer3d.setProjection(next);
  syncProjectionControls();
  showActionToast(next === 'orthographic' ? 'Projection: Orthographic' : 'Projection: Perspective');
}

export function setViewPopoverOpen(open: boolean): void {
  if (!vdom.viewPopover || !vdom.btnView) return;
  if (open) {
    setDisplayPopoverOpen(false);
    setVcContextMenuOpen(false);
  }
  vdom.viewPopover.classList.toggle('hidden', !open);
  vdom.btnView.setAttribute('aria-expanded', String(open));
  vdom.btnView.classList.toggle('active', open);
}

export function setVcContextMenuOpen(open: boolean): void {
  if (!vdom.vcContextMenu || !vdom.vcCaretBtn) return;
  if (vstate.currentMode !== '3d') open = false;
  if (open) {
    setViewPopoverOpen(false);
    setDisplayPopoverOpen(false);
    setVcHoverRegion(null);
  }
  vdom.vcContextMenu.classList.toggle('hidden', !open);
  vdom.vcCaretBtn.setAttribute('aria-expanded', String(open));
}

export function setShortcutsModalOpen(open: boolean): void {
  if (!vdom.shortcutsModal) return;
  if (open) {
    setViewPopoverOpen(false);
    setDisplayPopoverOpen(false);
    setVcContextMenuOpen(false);
    syncShortcutsModalState();
  }
  vdom.shortcutsModal.classList.toggle('hidden', !open);
}

export function closeAllMenusAndModals(): boolean {
  let closed = false;
  if (vdom.shortcutsModal && !vdom.shortcutsModal.classList.contains('hidden')) {
    setShortcutsModalOpen(false);
    closed = true;
  }
  if (vdom.viewPopover && !vdom.viewPopover.classList.contains('hidden')) {
    setViewPopoverOpen(false);
    closed = true;
  }
  if (vdom.vcContextMenu && !vdom.vcContextMenu.classList.contains('hidden')) {
    setVcContextMenuOpen(false);
    closed = true;
  }
  if (!vdom.displayPopover.classList.contains('hidden')) {
    setDisplayPopoverOpen(false);
    closed = true;
  }
  if (!vdom.pinPopover.classList.contains('hidden')) {
    vhooks.closePinPopover();
    closed = true;
  }
  return closed;
}

export function syncViewCubeModeUi(): void {
  const is2d = vstate.currentMode === '2d';
  vdom.viewportContainer.classList.toggle('mode-2d', is2d);
  if (vdom.viewcubeWidget) {
    vdom.viewcubeWidget.classList.toggle('hidden', is2d);
  }
  if (is2d) {
    setVcContextMenuOpen(false);
    setVcHoverRegion(null);
  }
  vdom.btnMeasure.disabled = false;
  vdom.btnMeasure.title = is2d
    ? 'Measure 2D distance & circles (M, Tab for X/Y lock)'
    : 'Measure 3D distance, wall thickness & angles (M, W, Tab)';
  document.querySelectorAll<HTMLButtonElement>('#view-popover .preset').forEach((btn) => {
    btn.disabled = is2d;
  });
  if (vdom.btnViewOrtho) {
    vdom.btnViewOrtho.disabled = is2d;
  }
  syncProjectionControls();
  syncShortcutsModalState();
  if (!is2d) {
    syncViewCubeTransform();
  }
  vhooks.updateExportStlButtonState();
  updateOverlayStackOffsets();
}

export function setVcHoverRegion(regionId: ViewCubeRegionId | null): void {
  if (vstate.vcCurrentHoverRegion === regionId) return;
  if (vstate.vcCurrentHoverRegion) {
    const prevCells = vstate.vcRegionCells.get(vstate.vcCurrentHoverRegion);
    if (prevCells) {
      for (const cell of prevCells) cell.classList.remove('vc-hot');
    }
  }
  vstate.vcCurrentHoverRegion = regionId;
  if (regionId) {
    const nextCells = vstate.vcRegionCells.get(regionId);
    if (nextCells) {
      for (const cell of nextCells) cell.classList.add('vc-hot');
    }
    if (vdom.vcHoverReadout) {
      vdom.vcHoverReadout.textContent = VIEWCUBE_REGIONS[regionId].label;
      vdom.vcHoverReadout.classList.add('visible');
    }
  } else if (vdom.vcHoverReadout) {
    vdom.vcHoverReadout.classList.remove('visible');
  }
}

export function initStaticTriadPool(): void {
  if (!vdom.vcTriadAxes || vstate.vcTriadPool.size > 0) return;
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
    vdom.vcTriadAxes.appendChild(group);
    vstate.vcTriadPool.set(d.id, { group, line, text });
  }
  vstate.vcTriadOriginDot = document.createElementNS(svgNS, 'circle');
  vstate.vcTriadOriginDot.setAttribute('cx', '12');
  vstate.vcTriadOriginDot.setAttribute('cy', '74');
  vstate.vcTriadOriginDot.setAttribute('r', '1.8');
  vdom.vcTriadAxes.appendChild(vstate.vcTriadOriginDot);
}

export function mountFusionViewCube(): void {
  if (!vdom.vcCube || vstate.vcFaceEls.size > 0) return;
  vdom.vcCube.textContent = '';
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
      let list = vstate.vcRegionCells.get(regionId);
      if (!list) {
        list = [];
        vstate.vcRegionCells.set(regionId, list);
      }
      list.push(cell);
      faceEl.appendChild(cell);
    });

    vdom.vcCube.appendChild(faceEl);
    if (centerBtn) {
      vstate.vcFaceEls.set(face.id, {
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

export function syncViewCubeTransform(): void {
  if (!vdom.vcCube || !vdom.viewcubeWidget || vstate.vcFaceEls.size === 0) return;
  const { theta, phi } = vruntime.renderer3d.getCameraAngles();
  const basis = vcComputeCameraBasis(theta, phi);
  vdom.vcCube.style.transform = vcComputeCssMatrix3d(basis);

  const isLight =
    document.documentElement.dataset.theme === 'light' ||
    Boolean(document.body?.classList.contains('theme-light'));
  for (const entry of vstate.vcFaceEls.values()) {
    entry.el.style.setProperty('--vc-shade', vcComputeFaceShade(entry.normal, isLight).toFixed(3));
  }

  vdom.viewcubeWidget.classList.toggle('pole-active', vcIsPoleView(phi));
  syncProjectionControls();

  if (vdom.vcTriadAxes && vstate.vcTriadPool.size === 3) {
    const projected = vcProjectTriadAxes(basis, 12, 74, 11);
    const orderKey = `${projected[0].id}${projected[1].id}${projected[2].id}`;
    for (const axis of projected) {
      const nodes = vstate.vcTriadPool.get(axis.id);
      if (!nodes) continue;
      const op = axis.opacity.toFixed(2);
      nodes.line.setAttribute('x2', axis.x2.toFixed(1));
      nodes.line.setAttribute('y2', axis.y2.toFixed(1));
      nodes.line.setAttribute('opacity', op);
      nodes.text.setAttribute('x', axis.labelX.toFixed(1));
      nodes.text.setAttribute('y', axis.labelY.toFixed(1));
      nodes.text.setAttribute('opacity', op);
    }
    if (orderKey !== vstate.vcLastTriadOrderKey) {
      vstate.vcLastTriadOrderKey = orderKey;
      for (const axis of projected) {
        const nodes = vstate.vcTriadPool.get(axis.id);
        if (nodes) vdom.vcTriadAxes.appendChild(nodes.group);
      }
      if (vstate.vcTriadOriginDot) {
        vdom.vcTriadAxes.appendChild(vstate.vcTriadOriginDot);
      }
    }
    if (vstate.vcTriadOriginDot) {
      vstate.vcTriadOriginDot.setAttribute('fill', isLight ? '#475569' : '#cbd5e1');
    }
  }
}

export function snapCameraToRegion(regionId: ViewCubeRegionId, fit = false): void {
  if (vstate.currentMode !== '3d') return;
  const reg = VIEWCUBE_REGIONS[regionId];
  if (!reg) return;
  vruntime.renderer3d.animateToAngles(reg.theta, reg.phi, { fit, durationMs: 180 });
  showActionToast(`View: ${reg.label}${fit ? ' + Fit' : ''}`);
}

export function snapCameraToPreset(preset: CameraPreset, fit = false): void {
  snapCameraToRegion(VIEWCUBE_PRESET_TO_REGION[preset], fit);
}

export function syncResponsiveViewportLayout(): void {
  const appW = vdom.appEl ? vdom.appEl.clientWidth : window.innerWidth;
  if (vdom.appEl && appW > 0) {
    vdom.appEl.classList.toggle('narrow-pane', appW < 680);
  }

  const vpW = vdom.viewportContainer.clientWidth;
  if (vpW > 0) {
    const nextTier = vcComputeViewportTier(vpW);
    vdom.viewportContainer.classList.toggle('vc-compact', nextTier === 'compact');
    vdom.viewportContainer.classList.toggle('vc-micro', nextTier === 'micro');
    vdom.viewportContainer.classList.toggle('vp-diff-left', vpW < 620);
    vdom.viewportContainer.classList.toggle('vp-compact-bottom', vpW < 580);
    vdom.viewportContainer.classList.toggle('vp-stack-bottom', vpW < 360);

    if (nextTier !== vstate.vcCurrentTier) {
      vstate.vcCurrentTier = nextTier;
      const useShort = nextTier === 'micro';
      for (const entry of vstate.vcFaceEls.values()) {
        entry.centerBtn.textContent = useShort ? entry.shortText : entry.fullText;
      }
      setVcHoverRegion(null);
    }
  }
  updateOverlayStackOffsets();
}

export function handleEscapeCascade(): void {
  // 1. Cancel active in-flight render (if cancellable)
  if (
    !vdom.spinner.classList.contains('hidden') &&
    vdom.btnCancelRender &&
    !vdom.btnCancelRender.classList.contains('hidden') &&
    !vdom.btnCancelRender.disabled
  ) {
    vdom.btnCancelRender.click();
    return;
  }
  // 2. Close open modals & popovers
  if (closeAllMenusAndModals()) {
    return;
  }
  // 3. Exit Pin mode
  if (vstate.pinMode) {
    vhooks.setPinModeEnabled(false);
    showActionToast('Exited Pin mode');
    return;
  }
  // 4. Clear active measurement pick first, then exit Measure mode
  if (vstate.measureMode) {
    if (vstate.currentMeasurement.p1) {
      if (vstate.currentMode === '2d') vruntime.viewer2d.clearMeasurement();
      else vruntime.renderer3d.clearMeasurement();
      showActionToast('Cleared measurement');
    } else {
      vhooks.setMeasureModeEnabled(false);
      showActionToast('Exited Measure mode');
    }
  }
}

export function executeViewportShortcutAction(action: ViewportShortcutAction): void {
  switch (action.type) {
    case 'preset':
      snapCameraToPreset(action.preset, false);
      break;
    case 'fit':
      if (vstate.currentMode === '2d') {
        vruntime.viewer2d.fitToView();
      } else {
        vruntime.renderer3d.fitToModel();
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
      vhooks.setMeasureModeEnabled(!vstate.measureMode);
      break;
    case 'toggleMeasureLoupe':
      if (!vstate.measureMode || vstate.currentMode !== '3d') break;
      vhooks.applyMeasureVisualSettingsUpdate({ loupeEnabled: !vstate.measureVisualSettings.loupeEnabled });
      showActionToast(
        vstate.measureVisualSettings.loupeEnabled
          ? `Precision Loupe ON (${vstate.measureVisualSettings.loupeZoom.toFixed(1)}×)`
          : 'Precision Loupe OFF'
      );
      break;
    case 'cycleMeasureSubMode': {
      if (!vstate.measureMode || vstate.currentMode !== '3d') break;
      const nextMode = cycleMeasureSubMode(vruntime.renderer3d.getMeasureSubMode());
      vruntime.renderer3d.setMeasureSubMode(nextMode);
      const label =
        nextMode === 'wall' ? 'Wall Thickness' : nextMode === 'angle' ? '3-Pt Protractor' : '2-Point';
      showActionToast(`Measure: ${label}`);
      break;
    }
    case 'cycleMeasureAxis': {
      if (!vstate.measureMode) break;
      if (vstate.currentMode === '2d') {
        const nextAxis = cycleAxisLock(vruntime.viewer2d.getMeasureAxisLock(), action.reverse, true);
        vruntime.viewer2d.setMeasureAxisLock(nextAxis);
        showActionToast(`2D Axis Lock: ${nextAxis.toUpperCase()}`);
      } else if (vruntime.renderer3d.getMeasureSubMode() === '2pt') {
        const nextAxis = cycleAxisLock(vruntime.renderer3d.getMeasureAxisLock(), action.reverse, false);
        vruntime.renderer3d.setMeasureAxisLock(nextAxis);
        showActionToast(`Axis Lock: ${nextAxis.toUpperCase()}`);
      }
      break;
    }
    case 'toggleSection':
      showActionToast('Slice Plane (S) — coming in Wave 2A #7');
      break;
    case 'toggleHelp':
      setShortcutsModalOpen(Boolean(vdom.shortcutsModal?.classList.contains('hidden')));
      break;
    case 'escape':
      handleEscapeCascade();
      break;
  }
}

export function renderShortcutsModalGrid(): void {
  if (!vdom.shortcutsGrid) return;
  vdom.shortcutsGrid.textContent = '';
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
        vdom.canvas3d.focus({ preventScroll: true });
      });
      col.appendChild(row);
    }
    vdom.shortcutsGrid.appendChild(col);
  }
  syncShortcutsModalState();
}

export function syncShortcutsModalState(): void {
  if (!vdom.shortcutsGrid) return;
  const is2d = vstate.currentMode === '2d';
  vdom.shortcutsGrid.querySelectorAll<HTMLButtonElement>('.sc-row-btn').forEach((row) => {
    row.disabled = is2d && row.dataset.supports2d !== 'true';
  });
}

mountFusionViewCube();
renderShortcutsModalGrid();


export function toggleGridDisplay(): void {
  if (vstate.currentMode !== '3d') return;
  vstate.showGrid = !vstate.showGrid;
  vruntime.renderer3d.setShowGrid(vstate.showGrid);
  updateDisplayPopoverUi();
}

export function toggleAxesDisplay(): void {
  if (vstate.currentMode !== '3d') return;
  vstate.showAxes = !vstate.showAxes;
  vruntime.renderer3d.setShowAxes(vstate.showAxes);
  updateDisplayPopoverUi();
}

export function toggleWireframeDisplay(): void {
  if (vstate.currentMode !== '3d') return;
  vstate.showWireframe = !vstate.showWireframe;
  vruntime.renderer3d.setShowWireframe(vstate.showWireframe);
  updateDisplayPopoverUi();
}

export function toggleXRayDisplay(): void {
  if (vstate.currentMode !== '3d') return;
  vstate.xrayMode = !vstate.xrayMode;
  vruntime.renderer3d.setXRayMode(vstate.xrayMode);
  updateDisplayPopoverUi();
  syncSplitWipeUi();
  if (vstate.spatialPins.length > 0) {
    vhooks.updatePinOverlayPositions(true);
  }
}

export function setDisplayPopoverOpen(open: boolean): void {
  if (vstate.currentMode !== '3d') open = false;
  if (open) {
    setViewPopoverOpen(false);
    setVcContextMenuOpen(false);
  }
  vdom.displayPopover.classList.toggle('hidden', !open);
  vdom.btnDisplay.setAttribute('aria-expanded', String(open));
  updateDisplayPopoverUi();
}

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

export function bindViewCubeAndViewportEvents(signal?: AbortSignal): void {
  if (vdom.vcStage) {
    vdom.vcStage.addEventListener('pointermove', (e) => {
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
          vdom.vcStage.classList.add('dragging');
          setVcHoverRegion(null);
        }
        if (vcDragState.moved) {
          vruntime.renderer3d.orbitBy(dx * 0.011, dy * 0.011);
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
        vstate.vcCurrentTier
      );
      setVcHoverRegion(effective);
    });

    vdom.vcStage.addEventListener('pointerleave', () => {
      if (!vcDragState) setVcHoverRegion(null);
    });

    vdom.vcStage.addEventListener('pointerdown', (e) => {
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
      vdom.vcStage.setPointerCapture(e.pointerId);
    });

    vdom.vcStage.addEventListener('pointerup', (e) => {
      if (!vcDragState || vcDragState.pointerId !== e.pointerId) return;
      const drag = vcDragState;
      vcDragState = null;
      vdom.vcStage.classList.remove('dragging');
      try {
        vdom.vcStage.releasePointerCapture(drag.pointerId);
      } catch {
        // Ignore pointer capture release errors
      }
      if (!drag.moved && drag.regionId && drag.faceId) {
        const effective = vcResolveEffectiveRegion(drag.regionId, drag.faceId, vstate.vcCurrentTier);
        snapCameraToRegion(effective, false);
        vdom.canvas3d.focus({ preventScroll: true });
      }
    });

    vdom.vcStage.addEventListener('pointercancel', (e) => {
      if (!vcDragState || vcDragState.pointerId !== e.pointerId) return;
      vcDragState = null;
      vdom.vcStage.classList.remove('dragging');
    });
  }

  vdom.vcHomeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    snapCameraToPreset('iso', true);
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcRollCcw?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (vstate.currentMode !== '3d') return;
    const { theta, phi } = vruntime.renderer3d.getCameraAngles();
    vruntime.renderer3d.animateToAngles(vcComputePoleRollTarget(theta, phi, 'ccw'), phi, {
      fit: false,
      durationMs: 180,
    });
    showActionToast('Roll 90° CCW');
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcRollCw?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (vstate.currentMode !== '3d') return;
    const { theta, phi } = vruntime.renderer3d.getCameraAngles();
    vruntime.renderer3d.animateToAngles(vcComputePoleRollTarget(theta, phi, 'cw'), phi, {
      fit: false,
      durationMs: 180,
    });
    showActionToast('Roll 90° CW');
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcCaretBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setVcContextMenuOpen(Boolean(vdom.vcContextMenu?.classList.contains('hidden')));
  });

  vdom.vcMenuProj?.addEventListener('click', () => {
    setVcContextMenuOpen(false);
    toggleProjectionMode();
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcMenuFit?.addEventListener('click', () => {
    setVcContextMenuOpen(false);
    vruntime.renderer3d.fitToModel();
    showActionToast('Fit to model');
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcMenuHome?.addEventListener('click', () => {
    setVcContextMenuOpen(false);
    snapCameraToPreset('iso', true);
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.vcMenuShortcuts?.addEventListener('click', () => {
    setVcContextMenuOpen(false);
    setShortcutsModalOpen(true);
  });

  vdom.btnView?.addEventListener('click', (e) => {
    e.stopPropagation();
    setViewPopoverOpen(Boolean(vdom.viewPopover?.classList.contains('hidden')));
  });

  document.querySelectorAll<HTMLButtonElement>('.preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset as CameraPreset | undefined;
      setViewPopoverOpen(false);
      if (preset && vstate.currentMode === '3d') {
        snapCameraToPreset(preset, false);
        vdom.canvas3d.focus({ preventScroll: true });
      }
    });
  });

  vdom.btnViewOrtho?.addEventListener('click', () => {
    setViewPopoverOpen(false);
    toggleProjectionMode();
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.btnViewShortcuts?.addEventListener('click', () => {
    setViewPopoverOpen(false);
    setShortcutsModalOpen(true);
  });

  vdom.btnShortcutsClose?.addEventListener('click', () => {
    setShortcutsModalOpen(false);
    vdom.canvas3d.focus({ preventScroll: true });
  });

  vdom.shortcutsModal?.addEventListener('pointerdown', (e) => {
    if (e.target === vdom.shortcutsModal) {
      setShortcutsModalOpen(false);
    }
  });

  vdom.btnFit.addEventListener('click', () => {
    if (vstate.currentMode === '2d') vruntime.viewer2d.fitToView();
    else vruntime.renderer3d.fitToModel();
  });

  vdom.btnDisplay.addEventListener('click', (e) => {
    e.stopPropagation();
    setDisplayPopoverOpen(vdom.displayPopover.classList.contains('hidden'));
  });
  vdom.btnGrid.addEventListener('click', () => toggleGridDisplay());
  vdom.btnAxes.addEventListener('click', () => toggleAxesDisplay());
  vdom.btnWireframe.addEventListener('click', () => toggleWireframeDisplay());
  vdom.btnXRay.addEventListener('click', () => toggleXRayDisplay());

  const listenerOpts = signal ? { signal } : undefined;
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!(e.target instanceof Node)) return;
      if (!vdom.displayPopover.classList.contains('hidden') && !vdom.displayMenuWrap.contains(e.target)) {
        setDisplayPopoverOpen(false);
      }
      if (vdom.viewPopover && !vdom.viewPopover.classList.contains('hidden') && vdom.viewMenuWrap && !vdom.viewMenuWrap.contains(e.target)) {
        setViewPopoverOpen(false);
      }
      if (
        vdom.vcContextMenu &&
        !vdom.vcContextMenu.classList.contains('hidden') &&
        vdom.viewcubeWidget &&
        !vdom.viewcubeWidget.contains(e.target)
      ) {
        setVcContextMenuOpen(false);
      }
    },
    listenerOpts
  );

  window.addEventListener(
    'keydown',
    (e) => {
      const target = e.target as HTMLElement | null;
      const isCanvasFocused =
        target === vdom.canvas3d || target === vdom.viewportContainer || target === document.body;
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
        vstate.currentMode,
        { measureActive: vstate.measureMode, isCanvasFocused }
      );
      if (!action) return;
      e.preventDefault();
      executeViewportShortcutAction(action);
    },
    listenerOpts
  );
}
