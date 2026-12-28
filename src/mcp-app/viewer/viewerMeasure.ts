// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  MAX_KEPT_MEASUREMENTS,
  formatKeptMeasurementLabel,
  formatMeasureLength,
  nextKeptMeasurementId,
  type CircleSpacingMode,
  type KeptMeasurement,
  type MeasureAxisLock,
  type MeasureSnapFilters,
  type MeasureSubMode,
  type MeasureVisualSettings,
} from '../../shared/cadMeasure.ts';
import { projectWorldToScreen, type VisibleMeasurementCallout } from '../../shared/spatialPins.ts';
import type { MeasurementState } from '../../webview/renderer3d.ts';
import { vdom } from './viewerDom.ts';
import {
  formatSnapBadge,
  renderMeasureOverlayFrame,
  renderMeasureReticleSvg,
} from './viewerMeasureOverlay.ts';
import {
  showActionToast,
  updateOverlayStackOffsets,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';

export function syncMeasureOptionsUi(): void {
  const is2d = vstate.currentMode === '2d';
  const s = vstate.measureVisualSettings;
  if (vdom.btnMeasLoupe) {
    vdom.btnMeasLoupe.classList.toggle('hidden', is2d);
    vdom.btnMeasLoupe.classList.toggle('active', s.loupeEnabled);
    vdom.btnMeasLoupe.setAttribute('aria-pressed', String(s.loupeEnabled));
    vdom.btnMeasLoupe.textContent = s.loupeEnabled ? `Loupe ${s.loupeZoom.toFixed(1)}×` : 'Loupe';
  }
  if (vdom.btnMeasOptions) {
    vdom.btnMeasOptions.classList.toggle('hidden', is2d);
    vdom.btnMeasOptions.classList.toggle('active', vstate.measureOptionsOpen);
    vdom.btnMeasOptions.setAttribute('aria-expanded', String(vstate.measureOptionsOpen));
  }
  if (vdom.measOptionsPanel) {
    vdom.measOptionsPanel.classList.toggle('hidden', is2d || !vstate.measureOptionsOpen);
    vdom.measOptionsPanel.querySelectorAll<HTMLButtonElement>('[data-snap-filter]').forEach((btn) => {
      const key = btn.dataset.snapFilter as keyof MeasureSnapFilters | undefined;
      if (!key) return;
      const active = Boolean(s.filters[key]);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    vdom.measOptionsPanel.querySelectorAll<HTMLButtonElement>('[data-lw-preset]').forEach((btn) => {
      const val = Number(btn.dataset.lwPreset);
      btn.classList.toggle('active', Math.abs(s.lineWidth - val) < 0.05);
    });
  }
  if (vdom.measOptLw) vdom.measOptLw.value = String(s.lineWidth);
  if (vdom.measOptLwVal) vdom.measOptLwVal.textContent = `${s.lineWidth.toFixed(1)}px`;
  if (vdom.measOptZoom) vdom.measOptZoom.value = String(s.loupeZoom);
  if (vdom.measOptZoomVal) vdom.measOptZoomVal.textContent = `${s.loupeZoom.toFixed(1)}×`;
  if (vdom.measOptProx) vdom.measOptProx.value = String(Math.round(s.proximityRadiusPx));
  if (vdom.measOptProxVal) vdom.measOptProxVal.textContent = `${Math.round(s.proximityRadiusPx)}px`;
  if (vdom.measOptDots) vdom.measOptDots.value = String(Math.round(s.baselineDotOpacity * 100));
  if (vdom.measOptDotsVal) vdom.measOptDotsVal.textContent = `${Math.round(s.baselineDotOpacity * 100)}%`;
  if (vdom.btnMeasFaceReveal) {
    vdom.btnMeasFaceReveal.classList.toggle('active', s.faceAutoReveal);
    vdom.btnMeasFaceReveal.setAttribute('aria-pressed', String(s.faceAutoReveal));
  }
  if (vdom.btnMeasTether) {
    vdom.btnMeasTether.classList.toggle('active', s.showTether);
    vdom.btnMeasTether.setAttribute('aria-pressed', String(s.showTether));
  }
  if (vdom.btnMeasAnglePlane) {
    vdom.btnMeasAnglePlane.classList.toggle('active', s.showAnglePlane);
    vdom.btnMeasAnglePlane.setAttribute('aria-pressed', String(s.showAnglePlane));
  }
}

export function applyMeasureVisualSettingsUpdate(partial: Partial<MeasureVisualSettings>): void {
  vstate.measureVisualSettings = {
    ...vstate.measureVisualSettings,
    ...partial,
    filters: partial.filters
      ? { ...vstate.measureVisualSettings.filters, ...partial.filters }
      : { ...vstate.measureVisualSettings.filters },
  };
  vruntime.renderer3d.setMeasureVisualSettings(vstate.measureVisualSettings);
  syncMeasureOptionsUi();
  updateOverlayStackOffsets();
}

export function getDisplayedMeasurementValueMm(state: MeasurementState): number | null {
  if (state.mode === 'wall') {
    return state.wallResult ? state.wallResult.thickness : null;
  }
  if (state.radiusResult) {
    return state.radiusResult.radius;
  }
  if (state.circlePairSpacing) {
    if (vstate.circleSpacingMode === 'min' && state.circlePairSpacing.minDist !== null) {
      return state.circlePairSpacing.minDist;
    }
    if (vstate.circleSpacingMode === 'max' && state.circlePairSpacing.maxDist !== null) {
      return state.circlePairSpacing.maxDist;
    }
    return state.circlePairSpacing.centerDist;
  }
  if (state.p1 && !state.p2 && state.circle1) {
    return state.circle1.diameter;
  }
  return state.distance;
}

export function buildSpatialMeasurementVector(state: MeasurementState) {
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

export function copyMeasurementText(text: string): void {
  const onCopied = () => {
    if (vdom.btnMeasCopy) {
      vdom.btnMeasCopy.textContent = 'Copied ✓';
      setTimeout(() => {
        if (vdom.btnMeasCopy) vdom.btnMeasCopy.textContent = 'Copy';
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
    if (vdom.btnMeasCopy) {
      vdom.btnMeasCopy.textContent = 'Select';
      setTimeout(() => {
        if (vdom.btnMeasCopy) vdom.btnMeasCopy.textContent = 'Copy';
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

export function renderKeptMeasurementPills(): void {
  if (!vdom.measureKeptOverlay) return;
  vdom.measureKeptOverlay.textContent = '';
  if (vstate.currentMode !== '3d' || vstate.keptMeasurements.length === 0) return;

  const { width, height } = vruntime.renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return;
  const vp = vruntime.renderer3d.getViewProjectionMatrix();

  for (const km of vstate.keptMeasurements) {
    if (km.is2d) continue;
    const proj = projectWorldToScreen(km.anchor, vp, width, height);
    if (!proj || !proj.inView) continue;
    const pill = document.createElement('div');
    pill.className = 'meas-kept-pill';
    pill.textContent = `${km.id}: ${km.label}`;
    pill.style.left = `${Math.max(36, Math.min(width - 36, proj.x)).toFixed(1)}px`;
    pill.style.top = `${Math.max(16, Math.min(height - 16, proj.y)).toFixed(1)}px`;
    vdom.measureKeptOverlay.appendChild(pill);
  }
}

export function collectVisibleMeasurementCallouts(): VisibleMeasurementCallout[] {
  if (vstate.currentMode !== '3d' || vstate.keptMeasurements.length === 0) return [];
  const { width, height } = vruntime.renderer3d.getViewportCssSize();
  if (width <= 0 || height <= 0) return [];
  const vp = vruntime.renderer3d.getViewProjectionMatrix();
  const out: VisibleMeasurementCallout[] = [];
  for (const km of vstate.keptMeasurements) {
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

export function renderSavedMeasurementsList(): void {
  if (!vdom.measSavedWrap || !vdom.measSavedToggle || !vdom.measSavedList) return;
  const count = vstate.keptMeasurements.length;
  vdom.measSavedWrap.classList.toggle('hidden', count === 0);
  vdom.measSavedToggle.textContent = `Saved (${count}) ${vstate.savedListExpanded ? '▴' : '▾'}`;
  vdom.measSavedToggle.setAttribute('aria-expanded', String(vstate.savedListExpanded));
  vdom.measSavedList.classList.toggle('hidden', !vstate.savedListExpanded || count === 0);
  vdom.measSavedList.textContent = '';

  for (const km of vstate.keptMeasurements) {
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
      vstate.keptMeasurements = vstate.keptMeasurements.filter((x) => x.id !== km.id);
      syncKeptMeasurementsToRenderers();
    });
    row.append(left, del);
    vdom.measSavedList.appendChild(row);
  }
  updateOverlayStackOffsets();
}

export function syncKeptMeasurementsToRenderers(): void {
  vruntime.renderer3d.setKeptMeasurements(vstate.keptMeasurements);
  vruntime.viewer2d.setKeptMeasurements(vstate.keptMeasurements);
  renderKeptMeasurementPills();
  renderSavedMeasurementsList();
  handleMeasurementUpdate(vstate.currentMeasurement);
}

export function clearAllKeptMeasurements(): void {
  if (vstate.keptMeasurements.length === 0) return;
  vstate.keptMeasurements = [];
  vstate.savedListExpanded = false;
  vruntime.renderer3d.setKeptMeasurements([]);
  vruntime.viewer2d.setKeptMeasurements([]);
  renderKeptMeasurementPills();
  renderSavedMeasurementsList();
  handleMeasurementUpdate(vstate.currentMeasurement);
}

export function canKeepMeasurement(state: MeasurementState): boolean {
  if (vstate.keptMeasurements.length >= MAX_KEPT_MEASUREMENTS) return false;
  if (state.mode === 'angle') return Boolean(state.p1 && state.apex && state.p2 && typeof state.angleDeg === 'number');
  if (state.mode === 'wall') return Boolean(state.wallResult);
  return Boolean((state.p1 && state.p2 && state.distance !== null) || (state.p1 && state.circle1));
}

export function keepActiveMeasurement(): void {
  const id = nextKeptMeasurementId(vstate.keptMeasurements);
  const p1 = vstate.currentMeasurement.p1;
  if (!id || !canKeepMeasurement(vstate.currentMeasurement) || !p1) {
    showActionToast(`Saved limit (${MAX_KEPT_MEASUREMENTS}/${MAX_KEPT_MEASUREMENTS}) reached`);
    return;
  }
  const s = vstate.currentMeasurement;
  const mode: MeasureSubMode = s.mode ?? '2pt';
  let anchor: [number, number, number] = [p1[0], p1[1], p1[2]];
  let effectiveDistance = s.distance;
  if (mode === 'angle' && s.apex && s.p2 && typeof s.angleDeg === 'number') {
    anchor = [s.apex[0], s.apex[1], s.apex[2]];
  } else if (mode === 'wall' && s.wallResult) {
    effectiveDistance = s.wallResult.thickness;
    anchor = [
      (s.wallResult.entryPoint[0] + s.wallResult.exitPoint[0]) * 0.5,
      (s.wallResult.entryPoint[1] + s.wallResult.exitPoint[1]) * 0.5,
      (s.wallResult.entryPoint[2] + s.wallResult.exitPoint[2]) * 0.5,
    ];
  } else if (s.p2 && s.distance !== null) {
    effectiveDistance = getDisplayedMeasurementValueMm(s) ?? s.distance;
    anchor = [
      (p1[0] + s.p2[0]) * 0.5,
      (p1[1] + s.p2[1]) * 0.5,
      (p1[2] + s.p2[2]) * 0.5,
    ];
  }

  const baseEntry: KeptMeasurement = {
    id,
    mode,
    p1,
    p2: s.p2,
    apex: s.apex ?? null,
    distance: effectiveDistance,
    angleDeg: s.angleDeg ?? null,
    circleDiameter: s.circle1?.diameter ?? null,
    radiusMm: s.radiusResult?.radius ?? null,
    label: '',
    anchor,
    is2d: vstate.currentMode === '2d',
  };
  const entry: KeptMeasurement = {
    ...baseEntry,
    label: formatKeptMeasurementLabel(baseEntry, vstate.measureUnit),
  };

  vstate.keptMeasurements.push(entry);
  syncKeptMeasurementsToRenderers();
  showActionToast(`Saved ${id}: ${entry.label}`);
}

export function handleMeasurementUpdate(state: MeasurementState): void {
  vstate.currentMeasurement = state;
  const is2d = vstate.currentMode === '2d';
  const subMode: MeasureSubMode = is2d ? '2pt' : (state.mode ?? vruntime.renderer3d.getMeasureSubMode());
  const axisLock: MeasureAxisLock = is2d
    ? vruntime.viewer2d.getMeasureAxisLock()
    : (state.axisLock ?? vruntime.renderer3d.getMeasureAxisLock());
  const snapOn = is2d
    ? vruntime.viewer2d.getMeasureSnapEnabled()
    : (state.snapEnabled ?? vruntime.renderer3d.getMeasureSnapEnabled());

  if (vdom.btnMeasMode2pt) vdom.btnMeasMode2pt.classList.toggle('active', subMode === '2pt');
  if (vdom.btnMeasModeWall) {
    vdom.btnMeasModeWall.classList.toggle('hidden', is2d);
    vdom.btnMeasModeWall.classList.toggle('active', !is2d && subMode === 'wall');
  }
  if (vdom.btnMeasModeAngle) {
    vdom.btnMeasModeAngle.classList.toggle('hidden', is2d);
    vdom.btnMeasModeAngle.classList.toggle('active', !is2d && subMode === 'angle');
  }
  if (vdom.btnMeasSnap) {
    const effectiveSnap = subMode !== 'wall' && snapOn;
    vdom.btnMeasSnap.disabled = subMode === 'wall';
    vdom.btnMeasSnap.classList.toggle('active', effectiveSnap);
    vdom.btnMeasSnap.setAttribute('aria-pressed', String(effectiveSnap));
    vdom.btnMeasSnap.textContent = effectiveSnap ? 'Snap ✓' : 'Snap';
  }
  if (vdom.btnMeasUnit) {
    vdom.btnMeasUnit.textContent = vstate.measureUnit;
  }
  syncMeasureOptionsUi();
  if (vdom.measAxisRow) {
    vdom.measAxisRow.classList.toggle('hidden', subMode !== '2pt');
  }
  if (vdom.measAxisBar) {
    vdom.measAxisBar.querySelectorAll<HTMLButtonElement>('[data-axis]').forEach((btn) => {
      if (btn.dataset.axis === 'z') {
        btn.classList.toggle('hidden', is2d);
      }
      btn.classList.toggle('active', btn.dataset.axis === axisLock);
    });
  }
  if (vdom.btnMeasDelta) {
    vdom.btnMeasDelta.classList.toggle('hidden', is2d);
    const showDelta = vruntime.renderer3d.getShowDeltaGuides();
    vdom.btnMeasDelta.classList.toggle('active', showDelta);
    vdom.btnMeasDelta.setAttribute('aria-pressed', String(showDelta));
  }

  if (!vstate.measureMode && !state.p1 && vstate.keptMeasurements.length === 0) {
    vdom.hudMeasure.classList.add('hidden');
    updateOverlayStackOffsets();
    return;
  }
  if (!vstate.measureMode && state.p1 && !state.p2 && !state.circle1 && vstate.keptMeasurements.length === 0) {
    vdom.hudMeasure.classList.add('hidden');
    updateOverlayStackOffsets();
    return;
  }

  vdom.hudMeasure.classList.remove('hidden');
  if (vdom.measureDetails) {
    vdom.measureDetails.textContent = '';
    vdom.measureDetails.classList.add('hidden');
  }
  if (vdom.measCircleSpacing) {
    vdom.measCircleSpacing.classList.add('hidden');
  }

  const copyValMm = getDisplayedMeasurementValueMm(state);
  const hasCopyable = copyValMm !== null || (subMode === 'angle' && typeof state.angleDeg === 'number');
  if (vdom.btnMeasCopy) {
    vdom.btnMeasCopy.classList.toggle('hidden', !hasCopyable);
  }
  if (vdom.btnMeasKeep) {
    const showKeep = hasCopyable;
    vdom.btnMeasKeep.classList.toggle('hidden', !showKeep);
    vdom.btnMeasKeep.disabled = vstate.keptMeasurements.length >= MAX_KEPT_MEASUREMENTS;
    vdom.btnMeasKeep.textContent =
      vstate.keptMeasurements.length >= MAX_KEPT_MEASUREMENTS ? `Keep (${MAX_KEPT_MEASUREMENTS}/${MAX_KEPT_MEASUREMENTS})` : 'Keep';
  }

  const appendDetail = (text: string, className?: string): void => {
    if (!vdom.measureDetails) return;
    const span = document.createElement('span');
    if (className) span.className = className;
    span.textContent = text;
    vdom.measureDetails.appendChild(span);
    vdom.measureDetails.classList.remove('hidden');
  };

  if (subMode === 'angle') {
    if (!state.p1) {
      vdom.measureText.textContent = 'Protractor: click 1st arm point...';
    } else if (!state.apex) {
      vdom.measureText.textContent = 'Protractor: click apex (vertex)...';
    } else if (!state.p2) {
      vdom.measureText.textContent = 'Protractor: click 2nd arm point...';
    } else if (typeof state.angleDeg === 'number') {
      vdom.measureText.textContent = `∠ ${state.angleDeg.toFixed(1)}°`;
      if (state.anglePlaneLabel) {
        appendDetail(state.anglePlaneLabel, 'meas-tag');
      }
      if (typeof state.reflexAngleDeg === 'number') {
        appendDetail(`reflex ${state.reflexAngleDeg.toFixed(1)}°`, 'meas-tag');
      }
    } else {
      vdom.measureText.textContent = state.angleMessage || 'Degenerate angle';
    }
  } else if (subMode === 'wall') {
    const srcTag = state.wallSourceLabel ? ` (${state.wallSourceLabel})` : '';
    if (state.wallResult) {
      vdom.measureText.textContent = `Wall${srcTag}: ${formatMeasureLength(state.wallResult.thickness, vstate.measureUnit)}`;
      const [x, y, z] = state.wallResult.entryPoint;
      appendDetail(`@ (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)})`);
    } else if (state.wallMessage) {
      vdom.measureText.textContent = `Wall${srcTag}: ${state.wallMessage}`;
    } else {
      vdom.measureText.textContent = state.highPolyHoverDisabled
        ? `Click face for wall thickness (high-poly)`
        : `Hover or click face for wall thickness${srcTag}...`;
    }
  } else if (!state.p1) {
    vdom.measureText.textContent = state.highPolyHoverDisabled
      ? 'Click to measure (high-poly)...'
      : is2d
        ? 'Click first point on 2D drawing...'
        : 'Click first point on mesh...';
  } else if (!state.p2 || state.distance === null) {
    if (state.circle1) {
      vdom.measureText.textContent = `Ø ${formatMeasureLength(state.circle1.diameter, vstate.measureUnit)}  (R ${formatMeasureLength(state.circle1.radius, vstate.measureUnit)})`;
      appendDetail(`inferred, ${state.circle1.segments}-gon`, 'meas-tag');
      if (state.circle1.lowResolution) {
        appendDetail(`flat-to-flat -${state.circle1.flatToFlatErrorPct.toFixed(1)}%`, 'meas-warn');
      }
      appendDetail('Click rim for Radius or 2nd point...');
    } else {
      const [x, y, z] = state.p1;
      const snapLabel = formatSnapBadge(state.snap1);
      vdom.measureText.textContent = is2d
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
      vdom.measureText.textContent = `R ${formatMeasureLength(state.radiusResult.radius, vstate.measureUnit)}`;
      appendDetail(`Ø ${formatMeasureLength(state.radiusResult.diameter, vstate.measureUnit)} · Radius`, 'meas-tag');
    } else if (spacing && vdom.measCircleSpacing) {
      vdom.measCircleSpacing.classList.remove('hidden');
      const hasMinMax = spacing.minDist !== null && spacing.maxDist !== null;
      if (!hasMinMax && vstate.circleSpacingMode !== 'center') {
        vstate.circleSpacingMode = 'center';
      }
      vdom.measCircleSpacing.querySelectorAll<HTMLButtonElement>('[data-cspace]').forEach((btn) => {
        const mode = btn.dataset.cspace as CircleSpacingMode;
        btn.disabled = mode !== 'center' && !hasMinMax;
        btn.classList.toggle('active', mode === vstate.circleSpacingMode);
      });
      const label =
        vstate.circleSpacingMode === 'min'
          ? 'Min'
          : vstate.circleSpacingMode === 'max'
            ? 'Max'
            : 'Ctr';
      const val = getDisplayedMeasurementValueMm(state) ?? state.distance;
      vdom.measureText.textContent = `${label}: ${formatMeasureLength(val, vstate.measureUnit)}`;
    } else {
      const axisPrefix = axisLock !== 'free' ? `${axisLock.toUpperCase()}: ` : '';
      vdom.measureText.textContent = `${axisPrefix}${formatMeasureLength(state.distance, vstate.measureUnit)}`;
    }

    appendDetail(`ΔX ${formatMeasureLength(dx, vstate.measureUnit, false)}`, 'meas-dx');
    appendDetail(`ΔY ${formatMeasureLength(dy, vstate.measureUnit, false)}`, 'meas-dy');
    if (!is2d) {
      appendDetail(`ΔZ ${formatMeasureLength(dz, vstate.measureUnit, false)}`, 'meas-dz');
    }

    const s1 = formatSnapBadge(state.snap1);
    const s2 = formatSnapBadge(state.snap2);
    if (s1 || s2) {
      appendDetail(`${s1 || 'Surf'}→${s2 || 'Surf'}`, 'meas-tag');
    }
    if (!is2d && state.faceAngle) {
      if (state.faceAngle.isParallel && state.faceAngle.perpDistance !== null) {
        appendDetail(`⊥ ${formatMeasureLength(state.faceAngle.perpDistance, vstate.measureUnit)}`, 'meas-tag');
      } else {
        const approx = state.faceAngle.isNearParallel ? '~' : '';
        appendDetail(`${approx}∠ ${state.faceAngle.angleDeg.toFixed(1)}°`, 'meas-tag');
      }
    }
    if (state.circle1 && !state.radiusResult) {
      appendDetail(`C1 Ø${formatMeasureLength(state.circle1.diameter, vstate.measureUnit)}`, 'meas-tag');
    }
    if (state.circle2 && !state.radiusResult) {
      appendDetail(`C2 Ø${formatMeasureLength(state.circle2.diameter, vstate.measureUnit)}`, 'meas-tag');
    }
  }
  updateOverlayStackOffsets();
}

export function syncMeasureModeForActiveViewport(mode: '2d' | '3d'): void {
  if (mode === '2d') {
    vruntime.renderer3d.setMeasureMode(false, false);
    vruntime.viewer2d.setMeasureMode(vstate.measureMode, false);
    renderMeasureOverlayFrame(null);
    renderMeasureReticleSvg(null);
    renderKeptMeasurementPills();
    handleMeasurementUpdate(vruntime.viewer2d.getMeasurementState());
  } else {
    vruntime.viewer2d.setMeasureMode(false, false);
    vruntime.renderer3d.setMeasureMode(vstate.measureMode, false);
    renderKeptMeasurementPills();
    handleMeasurementUpdate(vruntime.renderer3d.getMeasurementState());
  }
}

export function setMeasureModeEnabled(enabled: boolean): void {
  vstate.measureMode = enabled;
  if (vstate.measureMode && vstate.pinMode) {
    vhooks.setPinModeEnabled(false);
  }
  vdom.btnMeasure.classList.toggle('active', vstate.measureMode);
  if (vstate.currentMode === '2d') {
    vruntime.renderer3d.setMeasureMode(false, false);
    vruntime.viewer2d.setMeasureMode(vstate.measureMode);
    if (!vstate.measureMode) {
      renderMeasureOverlayFrame(null);
      renderMeasureReticleSvg(null);
    }
    handleMeasurementUpdate(vruntime.viewer2d.getMeasurementState());
  } else {
    vruntime.viewer2d.setMeasureMode(false, false);
    vruntime.renderer3d.setMeasureMode(vstate.measureMode);
    if (!vstate.measureMode) {
      renderMeasureOverlayFrame(null);
      renderMeasureReticleSvg(null);
    }
    handleMeasurementUpdate(vruntime.renderer3d.getMeasurementState());
  }
}

export function bindMeasureEvents(): void {
  vdom.btnMeasure.addEventListener('click', () => {
    setMeasureModeEnabled(!vstate.measureMode);
  });
  vdom.btnMeasureClear.addEventListener('click', () => {
    if (vstate.currentMode === '2d') vruntime.viewer2d.clearMeasurement();
    else vruntime.renderer3d.clearMeasurement();
  });

  vdom.btnMeasMode2pt?.addEventListener('click', () => {
    vruntime.renderer3d.setMeasureSubMode('2pt');
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasModeWall?.addEventListener('click', () => {
    vruntime.renderer3d.setMeasureSubMode('wall');
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasModeAngle?.addEventListener('click', () => {
    vruntime.renderer3d.setMeasureSubMode('angle');
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasSnap?.addEventListener('click', () => {
    if (vstate.currentMode === '2d') {
      vruntime.viewer2d.setMeasureSnapEnabled(!vruntime.viewer2d.getMeasureSnapEnabled());
    } else {
      vruntime.renderer3d.setMeasureSnapEnabled(!vruntime.renderer3d.getMeasureSnapEnabled());
      vdom.canvas3d.focus({ preventScroll: true });
    }
  });
  vdom.btnMeasUnit?.addEventListener('click', () => {
    vstate.measureUnit = vstate.measureUnit === 'mm' ? 'in' : 'mm';
    vruntime.renderer3d.setMeasureUnit(vstate.measureUnit);
    try {
      window.localStorage?.setItem('openscad.measureUnit', vstate.measureUnit);
    } catch {
      // Sandboxed opaque-origin iframe: keep in-memory preference only
    }
    if (vstate.keptMeasurements.length > 0) {
      vstate.keptMeasurements = vstate.keptMeasurements.map((km) => ({
        ...km,
        label: formatKeptMeasurementLabel(km, vstate.measureUnit),
      }));
      syncKeptMeasurementsToRenderers();
    } else {
      handleMeasurementUpdate(vstate.currentMeasurement);
    }
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasCopy?.addEventListener('click', () => {
    if (vstate.currentMeasurement.mode === 'angle' && typeof vstate.currentMeasurement.angleDeg === 'number') {
      copyMeasurementText(`${vstate.currentMeasurement.angleDeg.toFixed(1)}°`);
      return;
    }
    const valMm = getDisplayedMeasurementValueMm(vstate.currentMeasurement);
    if (valMm !== null) {
      copyMeasurementText(formatMeasureLength(valMm, vstate.measureUnit));
    }
  });
  vdom.btnMeasKeep?.addEventListener('click', () => {
    keepActiveMeasurement();
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.measSavedToggle?.addEventListener('click', () => {
    vstate.savedListExpanded = !vstate.savedListExpanded;
    renderSavedMeasurementsList();
  });
  vdom.btnMeasSavedClear?.addEventListener('click', () => {
    clearAllKeptMeasurements();
    handleMeasurementUpdate(vstate.currentMeasurement);
  });
  vdom.measAxisBar?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-axis]');
    const axis = btn?.dataset.axis as MeasureAxisLock | undefined;
    if (!axis) return;
    if (vstate.currentMode === '2d') {
      vruntime.viewer2d.setMeasureAxisLock(axis);
    } else {
      vruntime.renderer3d.setMeasureAxisLock(axis);
      vdom.canvas3d.focus({ preventScroll: true });
    }
  });
  vdom.btnMeasDelta?.addEventListener('click', () => {
    vruntime.renderer3d.setShowDeltaGuides(!vruntime.renderer3d.getShowDeltaGuides());
    handleMeasurementUpdate(vstate.currentMeasurement);
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.measCircleSpacing?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-cspace]');
    const mode = btn?.dataset.cspace as CircleSpacingMode | undefined;
    if (!mode || btn?.disabled) return;
    vstate.circleSpacingMode = mode;
    handleMeasurementUpdate(vstate.currentMeasurement);
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasLoupe?.addEventListener('click', () => {
    applyMeasureVisualSettingsUpdate({ loupeEnabled: !vstate.measureVisualSettings.loupeEnabled });
    vdom.canvas3d.focus({ preventScroll: true });
  });
  vdom.btnMeasOptions?.addEventListener('click', () => {
    vstate.measureOptionsOpen = !vstate.measureOptionsOpen;
    syncMeasureOptionsUi();
    updateOverlayStackOffsets();
  });
  vdom.measOptionsPanel?.addEventListener('click', (e) => {
    const filterBtn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-snap-filter]');
    if (filterBtn) {
      const key = filterBtn.dataset.snapFilter as keyof MeasureSnapFilters | undefined;
      if (key) {
        applyMeasureVisualSettingsUpdate({
          filters: { ...vstate.measureVisualSettings.filters, [key]: !vstate.measureVisualSettings.filters[key] },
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
  vdom.measOptLw?.addEventListener('input', () => {
    const val = Number(vdom.measOptLw?.value);
    if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ lineWidth: val });
  });
  vdom.measOptZoom?.addEventListener('input', () => {
    const val = Number(vdom.measOptZoom?.value);
    if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ loupeZoom: val });
  });
  vdom.measOptProx?.addEventListener('input', () => {
    const val = Number(vdom.measOptProx?.value);
    if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ proximityRadiusPx: val });
  });
  vdom.measOptDots?.addEventListener('input', () => {
    const val = Number(vdom.measOptDots?.value);
    if (Number.isFinite(val)) applyMeasureVisualSettingsUpdate({ baselineDotOpacity: val / 100 });
  });
  vdom.btnMeasFaceReveal?.addEventListener('click', () => {
    applyMeasureVisualSettingsUpdate({ faceAutoReveal: !vstate.measureVisualSettings.faceAutoReveal });
  });
  vdom.btnMeasTether?.addEventListener('click', () => {
    applyMeasureVisualSettingsUpdate({ showTether: !vstate.measureVisualSettings.showTether });
  });
  vdom.btnMeasAnglePlane?.addEventListener('click', () => {
    applyMeasureVisualSettingsUpdate({ showAnglePlane: !vstate.measureVisualSettings.showAnglePlane });
  });
}
