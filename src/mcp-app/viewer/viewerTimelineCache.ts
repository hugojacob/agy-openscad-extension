// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { toDisplayDescendingIterations, type TimelineSelection } from '../../shared/iterationHistory.ts';
import type {
  DiffComputationMode,
  DiffLayerVisibility,
  IterationSummary,
} from '../../shared/protocol.ts';
import { summarizePinCountsByIteration } from '../../shared/spatialPins.ts';
import { vdom } from './viewerDom.ts';
import {
  VIEWER_MESH_CACHE_LIMIT,
  getActiveIterationSummary,
  getLatestTimelineIteration,
  isViewingHistoricalIteration,
  syncDrawerWorkspaceLayout,
  updateOverlayStackOffsets,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';
import type { RenderPayload } from './viewerTypes.ts';

export function cacheViewerMesh(modelKey: string | null, iterId: string | undefined, mode: '3d' | '2d', dataText: string): void {
  if (!modelKey || !iterId || !dataText) return;
  const key = `${modelKey}:${iterId}`;
  vstate.viewerMeshCache.delete(key);
  vstate.viewerMeshCache.set(key, { mode, dataText });
  while (vstate.viewerMeshCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = vstate.viewerMeshCache.keys().next().value;
    if (oldest !== undefined) vstate.viewerMeshCache.delete(oldest);
    else break;
  }
}

export function getCachedViewerMesh(iterId: string): { mode: '3d' | '2d'; dataText: string } | null {
  if (vstate.isStandaloneMode) {
    const entry = vstate.standaloneTimelineMap.get(iterId);
    if (entry?.dataText) {
      return { mode: entry.mode, dataText: entry.dataText };
    }
  }
  if (!vstate.currentModelKey) return null;
  return vstate.viewerMeshCache.get(`${vstate.currentModelKey}:${iterId}`) ?? null;
}

export function makeViewerIterationCacheKey(
  modelKey: string,
  iterId: string,
  depsSha256: string | undefined
): string {
  return `${modelKey}:${iterId}:${depsSha256 || 'none'}`;
}

export function cacheViewerIterationPayload(
  modelKey: string | null,
  iterId: string,
  depsSha256: string | undefined,
  payload: RenderPayload
): void {
  if (!modelKey || !iterId || !payload.ok || payload.isDiff || payload.meshDeferred) return;
  const key = makeViewerIterationCacheKey(modelKey, iterId, depsSha256);
  vstate.viewerIterationPayloadCache.delete(key);
  vstate.viewerIterationPayloadCache.set(key, payload);
  while (vstate.viewerIterationPayloadCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = vstate.viewerIterationPayloadCache.keys().next().value;
    if (oldest !== undefined) vstate.viewerIterationPayloadCache.delete(oldest);
    else break;
  }
}

export function getCachedViewerIterationPayload(
  modelKey: string | null,
  iterId: string,
  depsSha256: string | undefined
): RenderPayload | null {
  if (!modelKey || !iterId) return null;
  const key = makeViewerIterationCacheKey(modelKey, iterId, depsSha256);
  const existing = vstate.viewerIterationPayloadCache.get(key);
  if (!existing) return null;
  vstate.viewerIterationPayloadCache.delete(key);
  vstate.viewerIterationPayloadCache.set(key, existing);
  return existing;
}

export function makeViewerDiffCacheKey(
  modelKey: string,
  fromId: string,
  fromDepsSha256: string | undefined,
  toId: string,
  toDepsSha256: string | undefined,
  mode: DiffComputationMode
): string {
  return `${modelKey}:${fromId}:${fromDepsSha256 || 'none'}:${toId}:${toDepsSha256 || 'none'}:${mode}`;
}

export function cacheViewerDiffPayload(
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
  vstate.viewerDiffPayloadCache.delete(key);
  vstate.viewerDiffPayloadCache.set(key, payload);
  while (vstate.viewerDiffPayloadCache.size > VIEWER_MESH_CACHE_LIMIT) {
    const oldest = vstate.viewerDiffPayloadCache.keys().next().value;
    if (oldest !== undefined) vstate.viewerDiffPayloadCache.delete(oldest);
    else break;
  }
}

export function getCachedViewerDiffPayload(
  modelKey: string | null,
  fromId: string,
  fromDepsSha256: string | undefined,
  toId: string,
  toDepsSha256: string | undefined,
  mode: DiffComputationMode
): RenderPayload | null {
  if (!modelKey) return null;
  const key = makeViewerDiffCacheKey(modelKey, fromId, fromDepsSha256, toId, toDepsSha256, mode);
  const existing = vstate.viewerDiffPayloadCache.get(key);
  if (!existing) return null;
  vstate.viewerDiffPayloadCache.delete(key);
  vstate.viewerDiffPayloadCache.set(key, existing);
  return existing;
}

export function clearViewerRevisionCaches(): void {
  vstate.viewerMeshCache.clear();
  vstate.viewerIterationPayloadCache.clear();
  vstate.viewerDiffPayloadCache.clear();
}

export function evictViewerPayloadCachesForModel(modelKey: string): void {
  const prefix = `${modelKey}:`;
  for (const key of Array.from(vstate.viewerIterationPayloadCache.keys())) {
    if (key.startsWith(prefix)) {
      vstate.viewerIterationPayloadCache.delete(key);
    }
  }
  for (const key of Array.from(vstate.viewerDiffPayloadCache.keys())) {
    if (key.startsWith(prefix)) {
      vstate.viewerDiffPayloadCache.delete(key);
    }
  }
}

export function getNormalizedSelectionIndices(sel: TimelineSelection | null): { fromIdx: number; toIdx: number } {
  if (!sel || vstate.timelineIterations.length === 0) {
    const last = Math.max(0, vstate.timelineIterations.length - 1);
    return { fromIdx: last, toIdx: last };
  }
  let fromIdx = vstate.timelineIterations.findIndex((it) => it.id === sel.fromId);
  let toIdx = vstate.timelineIterations.findIndex((it) => it.id === sel.toId);
  if (fromIdx < 0 && toIdx < 0) {
    const last = vstate.timelineIterations.length - 1;
    return { fromIdx: last, toIdx: last };
  }
  if (fromIdx < 0) fromIdx = toIdx;
  if (toIdx < 0) toIdx = fromIdx;
  if (fromIdx > toIdx) {
    return { fromIdx: toIdx, toIdx: fromIdx };
  }
  return { fromIdx, toIdx };
}

export function getDisplayDescendingIterations(): IterationSummary[] {
  return toDisplayDescendingIterations(vstate.timelineIterations);
}

export function getSelectionDescIndices(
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

export function setHistoryDrawerOpen(open: boolean, userAction = false): void {
  if (!vdom.historyDrawer) return;
  if (userAction) {
    vstate.historyDrawerUserToggled = true;
  }
  vstate.historyDrawerOpen = open;
  vdom.historyDrawer.classList.toggle('hidden', !open);
  vdom.btnHistory?.classList.toggle('active', open);
  if (open) {
    if (
      isViewingHistoricalIteration() &&
      !vstate.customizerUserDismissedWhileHistorical &&
      vdom.customizerDrawer.classList.contains('hidden')
    ) {
      vhooks.setCustomizerDrawerOpen(true, 'history_auto');
    } else {
      syncDrawerWorkspaceLayout();
    }
    vhooks.positionTimelineThumbsAndRange();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => vhooks.positionTimelineThumbsAndRange());
    }
  } else {
    if (vstate.customizerAutoOpenedForHistory && !vstate.customizerOpenedByUser) {
      vhooks.setCustomizerDrawerOpen(false, 'history_auto');
    } else {
      syncDrawerWorkspaceLayout();
    }
  }
}

export function updateHudChangeDescription(): void {
  if (!vdom.hudChangeDesc) return;
  const isDiff = vruntime.renderer3d.isDiffMode() || vruntime.viewer2d.isDiffMode();
  let text = '';
  let tooltip = '';
  let accent: 'none' | 'to' | 'from' = 'none';

  if (isDiff) {
    const toDesc = vstate.activeDiffToDescription?.trim() || '';
    const fromDesc = vstate.activeDiffFromDescription?.trim() || '';
    if (vstate.activeDiffMode === 'head') {
      if (fromDesc) {
        text = `${vstate.activeDiffFromLabel}: ${fromDesc}`;
        accent = 'from';
      } else if (toDesc) {
        text = `${vstate.activeDiffToLabel}: ${toDesc}`;
        accent = 'to';
      }
    } else if (toDesc) {
      text = `${vstate.activeDiffToLabel}: ${toDesc}`;
      accent = 'to';
    } else if (fromDesc) {
      text = `${vstate.activeDiffFromLabel}: ${fromDesc}`;
      accent = 'from';
    }
    const lines: string[] = [];
    if (toDesc) lines.push(`${vstate.activeDiffToLabel}: ${toDesc}`);
    if (fromDesc) lines.push(`${vstate.activeDiffFromLabel}: ${fromDesc}`);
    tooltip = lines.join('\n');
  } else {
    const activeIter = getActiveIterationSummary();
    const singleDesc = (activeIter?.description ?? vstate.activeSingleDescription ?? '').trim();
    if (singleDesc) {
      text = singleDesc;
      tooltip = singleDesc;
    }
  }

  vdom.hudChangeDesc.textContent = text;
  vdom.hudChangeDesc.title = tooltip;
  vdom.hudChangeDesc.classList.toggle('hidden', !text);
  vdom.hudChangeDesc.classList.toggle('hud-change-desc-to', accent === 'to');
  vdom.hudChangeDesc.classList.toggle('hud-change-desc-from', accent === 'from');
  vdom.viewportContainer.classList.toggle('has-hud-desc', Boolean(text));
  updateOverlayStackOffsets();
}

export function applyDiffLayerVisibilityUi(): void {
  document.querySelectorAll<HTMLButtonElement>('.timeline-layer-chip').forEach((chip) => {
    const layer = chip.dataset.layer as keyof DiffLayerVisibility | undefined;
    if (!layer) return;
    const enabled = Boolean(vstate.diffLayerVisibility[layer]);
    chip.classList.toggle('active', enabled);
    chip.setAttribute('aria-pressed', String(enabled));
  });
  vruntime.renderer3d.setDiffLayerVisibility(vstate.diffLayerVisibility);
  vruntime.viewer2d.setDiffLayerVisibility(vstate.diffLayerVisibility);
}

export function refreshTimelinePinDots(): void {
  if (!vdom.timelineTicksEl) return;
  const pinCounts = summarizePinCountsByIteration(vstate.spatialPins);
  vdom.timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick').forEach((btn) => {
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

export function getRestorableIteration(
  sel: TimelineSelection | null
): IterationSummary | null {
  if (vstate.isStandaloneMode || vstate.timelineIterations.length === 0) return null;
  if (!vstate.currentProjectId && !(vstate.currentFileUri && vstate.canWriteFile)) return null;
  const latest = getLatestTimelineIteration();
  if (!latest) return null;
  const { fromIdx, toIdx } = getNormalizedSelectionIndices(sel);
  const candidate = fromIdx !== toIdx ? vstate.timelineIterations[fromIdx] : vstate.timelineIterations[toIdx];
  if (!candidate || candidate.id === latest.id || candidate.status !== 'ok') {
    return null;
  }
  return candidate;
}
