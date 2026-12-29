// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  computeThreeWayDiffStats,
  computeTriangleSetMeshDiff,
  formatSurfaceDiffHudStats,
  formatThreeWayDiffHudStats,
} from '../../shared/geometryDiff.ts';
import {
  clampVerticalCompareDragIndex,
  countDiffableIterations,
  findDistinctComparePairForAnchor,
  findNextDiffableDescIndex,
  formatIterationCardDelta,
  formatIterationTriggerBadge,
  formatRelativeTimestamp,
  isDiffableIteration,
} from '../../shared/iterationHistory.ts';
import { parseOffMesh } from '../../shared/offParser.ts';
import type { DiffLayerVisibility, IterationSummary } from '../../shared/protocol.ts';
import { summarizePinCountsByIteration } from '../../shared/spatialPins.ts';
import { vdom } from './viewerDom.ts';
import {
  getLatestTimelineIteration,
  syncSplitWipeUi,
  vhooks,
  vruntime,
  vstate,
} from './viewerState.ts';
import {
  applyDiffLayerVisibilityUi,
  getCachedViewerMesh,
  getDisplayDescendingIterations,
  getNormalizedSelectionIndices,
  getRestorableIteration,
  getSelectionDescIndices,
  setHistoryDrawerOpen,
  updateHudChangeDescription,
} from './viewerTimelineCache.ts';

export function positionTimelineThumbsAndRange(): void {
  if (!vdom.timelineTicksEl || !vdom.timelineTrack || !vdom.timelineThumbFrom || !vdom.timelineThumbTo || !vdom.timelineRangeBar) {
    return;
  }
  const tickButtons = Array.from(vdom.timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick'));
  if (tickButtons.length === 0) {
    vdom.timelineThumbFrom.classList.add('hidden');
    vdom.timelineThumbTo.classList.add('hidden');
    vdom.timelineRangeBar.style.height = '0px';
    if (vdom.vsliderRailBg) vdom.vsliderRailBg.style.height = '0px';
    if (vdom.vsliderNodesEl) vdom.vsliderNodesEl.innerHTML = '';
    return;
  }

  const desc = getDisplayDescendingIterations();
  const effectiveSel = vstate.timelineDragSelection ?? vstate.timelineSelection;
  const { toDescIdx, fromDescIdx } = getSelectionDescIndices(effectiveSel, desc);
  const isDiffSel = toDescIdx < fromDescIdx;

  const centers = tickButtons.map((btn) => btn.offsetTop + btn.offsetHeight / 2);
  const firstY = centers[0] ?? 0;
  const lastY = centers[centers.length - 1] ?? firstY;

  if (vdom.vsliderRailBg) {
    vdom.vsliderRailBg.style.top = `${firstY}px`;
    vdom.vsliderRailBg.style.height = `${Math.max(0, lastY - firstY)}px`;
  }

  if (vdom.vsliderNodesEl) {
    vdom.vsliderNodesEl.innerHTML = '';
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
      vdom.vsliderNodesEl.appendChild(dot);
    }
  }

  const toY = centers[Math.max(0, Math.min(centers.length - 1, toDescIdx))] ?? firstY;
  const fromY = centers[Math.max(0, Math.min(centers.length - 1, fromDescIdx))] ?? toY;

  vdom.timelineTrack.classList.toggle('is-diff', isDiffSel);
  vdom.timelineThumbTo.classList.remove('hidden');
  vdom.timelineThumbTo.style.top = `${toY}px`;
  vdom.timelineThumbTo.setAttribute('aria-valuemin', '0');
  vdom.timelineThumbTo.setAttribute('aria-valuemax', String(Math.max(0, centers.length - 1)));
  vdom.timelineThumbTo.setAttribute('aria-valuenow', String(toDescIdx));

  if (isDiffSel) {
    // Compare Mode: A (red, older) and B (green, newer) strictly separated (toDescIdx < fromDescIdx)
    vdom.timelineThumbTo.textContent = 'B';
    vdom.timelineThumbTo.classList.add('is-diff-to');
    vdom.timelineThumbTo.title = `Target / After (B): ${desc[toDescIdx]?.label ?? ''} — drag vertically`;

    vdom.timelineThumbFrom.classList.remove('hidden');
    vdom.timelineThumbFrom.classList.add('is-diff-from');
    vdom.timelineThumbFrom.textContent = 'A';
    vdom.timelineThumbFrom.style.top = `${fromY}px`;
    vdom.timelineThumbFrom.setAttribute('aria-valuemin', '0');
    vdom.timelineThumbFrom.setAttribute('aria-valuemax', String(Math.max(0, centers.length - 1)));
    vdom.timelineThumbFrom.setAttribute('aria-valuenow', String(fromDescIdx));
    vdom.timelineThumbFrom.title = `Base / Before (A): ${desc[fromDescIdx]?.label ?? ''} — drag vertically`;

    vdom.timelineRangeBar.style.top = `${Math.min(toY, fromY)}px`;
    vdom.timelineRangeBar.style.height = `${Math.max(0, Math.abs(fromY - toY))}px`;
  } else {
    // Single View Mode: show a single clean blue scrubber handle so A & B never stack on the same position
    vdom.timelineThumbTo.textContent = '↕';
    vdom.timelineThumbTo.classList.remove('is-diff-to');
    vdom.timelineThumbTo.title = `Viewing ${desc[toDescIdx]?.label ?? ''} — drag vertically to scrub versions`;

    vdom.timelineThumbFrom.classList.add('hidden');
    vdom.timelineThumbFrom.classList.remove('is-diff-from');
    vdom.timelineRangeBar.style.top = `${toY}px`;
    vdom.timelineRangeBar.style.height = '0px';
  }

  tickButtons.forEach((btn, idx) => {
    btn.classList.toggle('active', !isDiffSel && idx === toDescIdx);
    btn.classList.toggle('endpoint-to', isDiffSel && idx === toDescIdx);
    btn.classList.toggle('endpoint-from', isDiffSel && idx === fromDescIdx);
    btn.classList.toggle('endpoint', isDiffSel && (idx === toDescIdx || idx === fromDescIdx));
    btn.classList.toggle('in-range', isDiffSel && idx > toDescIdx && idx < fromDescIdx);
  });
}

export function scrollTimelineToTick(iterId: string): void {
  if (!vdom.timelineTrackScroll || !vdom.timelineTicksEl) return;
  const escapedId =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(iterId) : iterId;
  const target = vdom.timelineTicksEl.querySelector<HTMLButtonElement>(
    `.timeline-tick[data-iteration-id="${escapedId}"]`
  );
  if (!target) return;
  const viewTop = vdom.timelineTrackScroll.scrollTop;
  const viewBottom = viewTop + vdom.timelineTrackScroll.clientHeight;
  const targetTop = target.offsetTop;
  const targetBottom = targetTop + target.offsetHeight;
  if (targetTop < viewTop + 12) {
    vdom.timelineTrackScroll.scrollTop = Math.max(0, targetTop - 20);
  } else if (targetBottom > viewBottom - 12) {
    vdom.timelineTrackScroll.scrollTop = Math.max(0, targetBottom - vdom.timelineTrackScroll.clientHeight + 20);
  }
}

export function renderHistoryDiffNotes(
  toIter: IterationSummary | undefined,
  fromIter: IterationSummary | undefined,
  isDiffSel: boolean
): void {
  if (!vdom.historyDiffNotes) return;
  vdom.historyDiffNotes.innerHTML = '';

  const rows: Array<{ badge: string; badgeClass: string; text: string }> = [];
  if (isDiffSel) {
    const toDesc = (toIter?.description ?? vstate.activeDiffToDescription ?? '').trim();
    const fromDesc = (fromIter?.description ?? vstate.activeDiffFromDescription ?? '').trim();
    if (toDesc) {
      rows.push({
        badge: `B · ${toIter?.label ?? vstate.activeDiffToLabel}`,
        badgeClass: 'history-note-badge-to',
        text: toDesc,
      });
    }
    if (fromDesc) {
      rows.push({
        badge: `A · ${fromIter?.label ?? vstate.activeDiffFromLabel}`,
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
    vdom.historyDiffNotes.classList.add('hidden');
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

    vdom.historyDiffNotes.appendChild(rowEl);
  }
  vdom.historyDiffNotes.classList.remove('hidden');
}

export function updateHistoryReadouts(
  desc: readonly IterationSummary[],
  toDescIdx: number,
  fromDescIdx: number
): void {
  const toIter = desc[toDescIdx];
  const fromIter = desc[fromDescIdx];
  const isDiffSel = Boolean(toIter && fromIter && toDescIdx < fromDescIdx);
  const diffableCount = countDiffableIterations(vstate.timelineIterations);

  if (vdom.historyCompareReadout) {
    vdom.historyCompareReadout.classList.toggle('hidden', !isDiffSel);
  }
  if (vdom.historySingleReadout) {
    vdom.historySingleReadout.classList.toggle('hidden', isDiffSel);
  }
  if (vdom.historyReadoutFrom && fromIter) {
    vdom.historyReadoutFrom.textContent = fromIter.label;
  }
  if (vdom.historyReadoutTo && toIter) {
    vdom.historyReadoutTo.textContent = toIter.label;
  }
  if (vdom.timelineRangeBadge && toIter) {
    vdom.timelineRangeBadge.textContent = isDiffSel && fromIter
      ? `${fromIter.label} → ${toIter.label}`
      : toIter.label;
  }
  if (vdom.btnTimelineCompareToggle) {
    vdom.btnTimelineCompareToggle.disabled = diffableCount < 2;
    vdom.btnTimelineCompareToggle.textContent = isDiffSel ? 'Single View' : 'Compare A → B';
    vdom.btnTimelineCompareToggle.title =
      diffableCount < 2
        ? 'Need at least 2 successful iterations to compare'
        : isDiffSel
          ? 'Switch back to viewing a single version'
          : 'Compare two distinct versions side-by-side (A ≠ B)';
  }
  if (vdom.historyFooterHint) {
    vdom.historyFooterHint.textContent = isDiffSel
      ? 'Drag A / B handles to compare'
      : diffableCount >= 2
        ? 'Click a version or Compare A → B'
        : 'Render or iterate to build history';
  }
  renderHistoryDiffNotes(toIter, fromIter, isDiffSel);
}

export function renderTimelineBar(scrollToActive = false): void {
  const totalCount = vstate.timelineIterations.length;
  if (vdom.historyCountBadge) {
    vdom.historyCountBadge.textContent = String(totalCount);
    vdom.historyCountBadge.classList.toggle('hidden', totalCount === 0);
  }
  if (vdom.historyEntrypointTag) {
    const showTag = vstate.historyLoadedViaFileOpen && totalCount > 0;
    vdom.historyEntrypointTag.classList.toggle('hidden', !showTag);
    if (showTag) {
      vdom.historyEntrypointTag.textContent = 'Loaded on open';
    }
  }

  if (!vdom.timelineTicksEl) {
    vhooks.updateHistoricalCustomizerGuard();
    vhooks.updateExportStlButtonState();
    return;
  }

  if (totalCount === 0) {
    if (vdom.timelineEmpty) vdom.timelineEmpty.classList.remove('hidden');
    if (vdom.timelineTrack) vdom.timelineTrack.classList.add('hidden');
    if (vdom.timelineFollowPill) vdom.timelineFollowPill.classList.add('hidden');
    if (vdom.btnTimelineRestore) vdom.btnTimelineRestore.classList.add('hidden');
    if (vdom.btnTimelineClear) vdom.btnTimelineClear.classList.add('hidden');
    if (vdom.btnHistoryStepOlder) vdom.btnHistoryStepOlder.disabled = true;
    if (vdom.btnHistoryStepNewer) vdom.btnHistoryStepNewer.disabled = true;
    if (vdom.btnTimelineCompareToggle) {
      vdom.btnTimelineCompareToggle.disabled = true;
      vdom.btnTimelineCompareToggle.textContent = 'Compare A → B';
    }
    if (vdom.historyCompareReadout) vdom.historyCompareReadout.classList.add('hidden');
    if (vdom.historySingleReadout) vdom.historySingleReadout.classList.remove('hidden');
    if (vdom.historyDiffNotes) {
      vdom.historyDiffNotes.innerHTML = '';
      vdom.historyDiffNotes.classList.add('hidden');
    }
    if (vdom.timelineRangeBadge) vdom.timelineRangeBadge.textContent = '—';
    if (vdom.historyFooterHint) vdom.historyFooterHint.textContent = 'No versions tracked yet';
    vdom.timelineTicksEl.innerHTML = '';
    positionTimelineThumbsAndRange();
    vhooks.updateHistoricalCustomizerGuard();
    vhooks.updateExportStlButtonState();
    return;
  }

  if (vdom.timelineEmpty) vdom.timelineEmpty.classList.add('hidden');
  if (vdom.timelineTrack) vdom.timelineTrack.classList.remove('hidden');

  const desc = getDisplayDescendingIterations();
  const effectiveSel = vstate.timelineDragSelection ?? vstate.timelineSelection;
  const { toDescIdx, fromDescIdx } = getSelectionDescIndices(effectiveSel, desc);
  const toIter = desc[toDescIdx];
  const isDiffSel = toDescIdx < fromDescIdx;

  updateHistoryReadouts(desc, toDescIdx, fromDescIdx);

  if (vdom.btnHistoryStepNewer) {
    vdom.btnHistoryStepNewer.disabled = findNextDiffableDescIndex(desc, toDescIdx, -1) === -1;
  }
  if (vdom.btnHistoryStepOlder) {
    vdom.btnHistoryStepOlder.disabled = findNextDiffableDescIndex(desc, toDescIdx, 1) === -1;
  }

  if (vdom.timelineFollowPill) {
    const pendingIter = vstate.pendingNewIterationId
      ? vstate.timelineIterations.find((it) => it.id === vstate.pendingNewIterationId)
      : null;
    vdom.timelineFollowPill.classList.toggle('hidden', !pendingIter);
    if (pendingIter) {
      vdom.timelineFollowPill.textContent = `New ${pendingIter.label} →`;
    }
  }

  if (vdom.btnTimelineRestore) {
    const restorable = getRestorableIteration(effectiveSel);
    vdom.btnTimelineRestore.classList.toggle('hidden', !restorable && !vstate.isCheckingOutIteration);
    if (vstate.isCheckingOutIteration) {
      vhooks.updateCheckoutRestoreButtonState();
    } else if (!restorable || vstate.restoreDriftPendingIterId !== restorable.id) {
      vstate.restoreDriftPendingIterId = null;
      vdom.btnTimelineRestore.disabled = false;
      vdom.btnTimelineRestore.classList.remove('checking-out');
      vdom.btnTimelineRestore.removeAttribute('aria-busy');
      if (restorable) {
        vdom.btnTimelineRestore.textContent = `Restore ${restorable.label}`;
        vdom.btnTimelineRestore.title = `Checkout ${vstate.currentDisplayName} and its dependencies to ${restorable.label}`;
      }
    }
  }

  if (vdom.btnTimelineClear) {
    const showClear =
      !vstate.isStandaloneMode &&
      totalCount > 0 &&
      vstate.timelineIsInline &&
      vstate.canMutateHistory;
    vdom.btnTimelineClear.classList.toggle('hidden', !showClear);
  }

  const pinCounts = summarizePinCountsByIteration(vstate.spatialPins);
  const nowMs = Date.now();
  vdom.timelineTicksEl.innerHTML = '';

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
      vstate.pendingNewIterationId = null;
      vstate.restoreDriftPendingIterId = null;
      vstate.timelineSelection = { fromId: iter.id, toId: iter.id };
      renderTimelineBar(false);
      void vhooks.loadIterationById(iter.id, true);
    });

    vdom.timelineTicksEl.appendChild(btn);
  }

  positionTimelineThumbsAndRange();
  syncSplitWipeUi();
  vhooks.updateHistoricalCustomizerGuard();
  vhooks.updateExportStlButtonState();
  if (scrollToActive && toIter) {
    scrollTimelineToTick(toIter.id);
  }
}

export function findClosestCardDescIndex(clientY: number, onlyDiffable: boolean): number {
  if (!vdom.timelineTicksEl) return -1;
  const desc = getDisplayDescendingIterations();
  const tickButtons = Array.from(vdom.timelineTicksEl.querySelectorAll<HTMLButtonElement>('.timeline-tick'));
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

export function previewInstantDragOverlay(fromId: string, toId: string): void {
  if (fromId === toId) {
    const cached = getCachedViewerMesh(toId);
    const iter = vstate.timelineIterations.find((it) => it.id === toId);
    if (!cached || !iter) return;
    if (cached.mode === '3d') {
      try {
        const mesh = parseOffMesh(cached.dataText);
        vhooks.exitDiffMode(false);
        vstate.currentMode = '3d';
        vdom.viewer2dEl.classList.add('hidden');
        vdom.canvas3d.classList.remove('hidden');
        vstate.currentBounds = mesh.bounds;
        vstate.currentTriangleCount = mesh.triangleCount;
        vstate.activeIterationId = iter.id;
        vstate.activeSingleDescription = iter.description ?? null;
        vruntime.renderer3d.setMesh(mesh, true);
        vdom.hudFile.textContent = `${vstate.currentDisplayName} (${iter.label})`;
        updateHudChangeDescription();
      } catch {
        // Ignore parse issues during drag scrub
      }
    }
    return;
  }

  const fromCached = getCachedViewerMesh(fromId);
  const toCached = getCachedViewerMesh(toId);
  const fromIter = vstate.timelineIterations.find((it) => it.id === fromId);
  const toIter = vstate.timelineIterations.find((it) => it.id === toId);
  if (!fromCached || !toCached || !fromIter || !toIter) return;
  if (fromCached.mode !== toCached.mode) return;

  const rangeLabel = `${fromIter.label}→${toIter.label}`;
  vstate.activeDiffFromLabel = fromIter.label;
  vstate.activeDiffToLabel = toIter.label;
  vstate.activeDiffFromDescription = fromIter.description ?? null;
  vstate.activeDiffToDescription = toIter.description ?? null;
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
      vstate.currentMode = '3d';
      vdom.viewer2dEl.classList.add('hidden');
      vdom.canvas3d.classList.remove('hidden');
      vstate.activeDiffStats = stats;
      vstate.activeDiffComputationMode = 'overlay';
      vstate.activeDiffSurfaceCounts = useSurfaceDiff && surfaceDiff
        ? {
            unchangedTriangles: surfaceDiff.unchangedTriangles,
            addedTriangles: surfaceDiff.addedTriangles,
            removedTriangles: surfaceDiff.removedTriangles,
          }
        : null;
      vstate.activeDiffRef = fromIter.label;
      vstate.activeDiffRangeLabel = rangeLabel;
      vstate.activeIterationId = toIter.id;
      vstate.currentBounds = stats.combinedBounds;
      vstate.currentTriangleCount = currentMesh.triangleCount;
      vdom.hudFile.textContent = `${vstate.currentDisplayName} (${rangeLabel})`;
      vdom.diffRefLabel.textContent = 'Removed';
      vdom.hudDiff.classList.remove('hidden');
      if (useSurfaceDiff && surfaceDiff) {
        vruntime.renderer3d.setThreeWayDiffMeshes(
          surfaceDiff.unchangedMesh,
          surfaceDiff.addedMesh,
          surfaceDiff.removedMesh,
          currentMesh,
          headMesh,
          true,
          undefined,
          vstate.activeDiffMode
        );
      } else {
        vruntime.renderer3d.setDiffMeshes(currentMesh, headMesh, true, vstate.activeDiffMode);
      }
      vruntime.renderer3d.setDiffLayerVisibility(vstate.diffLayerVisibility);
      vdom.hudStats.textContent = vstate.activeDiffSurfaceCounts
        ? formatSurfaceDiffHudStats(stats, vstate.activeDiffSurfaceCounts, vstate.activeDiffMode, rangeLabel)
        : formatThreeWayDiffHudStats(stats, vstate.activeDiffMode, rangeLabel);
      syncSplitWipeUi();
    } catch {
      // Ignore parse issues during drag scrub
    }
  } else {
    try {
      vstate.currentMode = '2d';
      vdom.canvas3d.classList.add('hidden');
      vdom.viewer2dEl.classList.remove('hidden');
      vstate.activeDiffComputationMode = 'overlay';
      vstate.activeDiffSurfaceCounts = null;
      vstate.activeDiffRef = fromIter.label;
      vstate.activeDiffRangeLabel = rangeLabel;
      vstate.activeIterationId = toIter.id;
      vdom.hudFile.textContent = `${vstate.currentDisplayName} (${rangeLabel})`;
      vdom.diffRefLabel.textContent = 'Removed';
      vdom.hudDiff.classList.remove('hidden');
      vruntime.viewer2d.setDiffSvgs(
        '',
        toCached.dataText,
        fromCached.dataText,
        vstate.diffLayerVisibility,
        true,
        fromCached.dataText,
        toCached.dataText
      );
      vdom.hudStats.textContent = `2D Diff ${rangeLabel} (Overlay preview)`;
      syncSplitWipeUi();
    } catch {
      // Ignore parse issues during drag scrub
    }
  }
}

export function bindTimelineThumbInteraction(
  thumbEl: HTMLButtonElement | null,
  which: 'from' | 'to'
): void {
  if (!thumbEl) return;

  thumbEl.addEventListener('pointerdown', (e) => {
    if (vstate.timelineIterations.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    vstate.timelineDraggingThumb = which;
    const { fromIdx, toIdx } = getNormalizedSelectionIndices(vstate.timelineSelection);
    vstate.timelineDragSelection = {
      fromId: vstate.timelineIterations[fromIdx]?.id ?? '',
      toId: vstate.timelineIterations[toIdx]?.id ?? '',
    };
    thumbEl.classList.add('dragging');
    vdom.timelineTrack?.classList.add('dragging');
    try {
      thumbEl.setPointerCapture(e.pointerId);
    } catch {
      // Non-fatal in minimal DOM shims
    }
  });

  thumbEl.addEventListener('pointermove', (e) => {
    if (vstate.timelineDraggingThumb !== which || !vstate.timelineDragSelection) return;
    const desc = getDisplayDescendingIterations();
    if (desc.length === 0) return;

    const { toDescIdx, fromDescIdx } = getSelectionDescIndices(vstate.timelineDragSelection, desc);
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
      (nextFromId === vstate.timelineDragSelection.fromId && nextToId === vstate.timelineDragSelection.toId)
    ) {
      return;
    }

    vstate.timelineDragSelection = { fromId: nextFromId, toId: nextToId };
    positionTimelineThumbsAndRange();
    updateHistoryReadouts(desc, nextToDescIdx, nextFromDescIdx);
    previewInstantDragOverlay(nextFromId, nextToId);
  });

  const endThumbDrag = (e: PointerEvent): void => {
    if (vstate.timelineDraggingThumb !== which) return;
    vstate.timelineDraggingThumb = null;
    thumbEl.classList.remove('dragging');
    vdom.timelineTrack?.classList.remove('dragging');
    try {
      if (thumbEl.hasPointerCapture(e.pointerId)) {
        thumbEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Non-fatal
    }
    const committed = vstate.timelineDragSelection;
    vstate.timelineDragSelection = null;
    if (committed && committed.fromId && committed.toId) {
      vhooks.commitTimelineSelection(committed);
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
    const { toDescIdx, fromDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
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
      vhooks.commitTimelineSelection({ fromId: desc[nextFrom].id, toId: desc[nextTo].id });
    } else {
      const pickedId = desc[candidate].id;
      vhooks.commitTimelineSelection({ fromId: pickedId, toId: pickedId });
    }
  });
}

export function bindTimelineDrawerEvents(): void {
  // Right-Side Design History Drawer Controls
  vdom.btnHistory?.addEventListener('click', () => {
    setHistoryDrawerOpen(!vstate.historyDrawerOpen, true);
  });
  vdom.btnHistoryClose?.addEventListener('click', () => {
    setHistoryDrawerOpen(false, true);
  });

  vdom.btnHistoryStepOlder?.addEventListener('click', () => {
    const desc = getDisplayDescendingIterations();
    if (desc.length === 0) return;
    const { toDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
    const nextIdx = findNextDiffableDescIndex(desc, toDescIdx, 1);
    if (nextIdx === -1) return;
    const targetId = desc[nextIdx].id;
    vhooks.commitTimelineSelection({ fromId: targetId, toId: targetId });
  });

  vdom.btnHistoryStepNewer?.addEventListener('click', () => {
    const desc = getDisplayDescendingIterations();
    if (desc.length === 0) return;
    const { toDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
    const nextIdx = findNextDiffableDescIndex(desc, toDescIdx, -1);
    if (nextIdx === -1) return;
    const targetId = desc[nextIdx].id;
    vhooks.commitTimelineSelection({ fromId: targetId, toId: targetId });
  });

  vdom.btnTimelineCompareToggle?.addEventListener('click', () => {
    const desc = getDisplayDescendingIterations();
    if (desc.length < 2) return;
    const { toDescIdx, fromDescIdx } = getSelectionDescIndices(vstate.timelineSelection, desc);
    if (toDescIdx < fromDescIdx) {
      // Exit Compare Mode -> Single View on Target (B)
      const targetId = desc[toDescIdx]?.id;
      if (targetId) {
        vhooks.commitTimelineSelection({ fromId: targetId, toId: targetId });
      }
      return;
    }
    // Enter Compare Mode -> strictly distinct A & B pair (toDescIdx < fromDescIdx)
    const pair = findDistinctComparePairForAnchor(desc, toDescIdx);
    if (!pair) return;
    vhooks.commitTimelineSelection({
      fromId: desc[pair.fromDescIdx].id,
      toId: desc[pair.toDescIdx].id,
    });
  });

  // Diff layer chips, follow pill, restore, clear, vertical non-overlapping dual thumbs
  document.querySelectorAll<HTMLButtonElement>('.timeline-layer-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const layer = chip.dataset.layer as keyof DiffLayerVisibility | undefined;
      if (!layer) return;
      vstate.diffLayerVisibility = {
        ...vstate.diffLayerVisibility,
        [layer]: !vstate.diffLayerVisibility[layer],
      };
      applyDiffLayerVisibilityUi();
    });
  });

  vdom.timelineFollowPill?.addEventListener('click', () => {
    const targetId = vstate.pendingNewIterationId || getLatestTimelineIteration()?.id;
    if (!targetId) return;
    vstate.pendingNewIterationId = null;
    vstate.restoreDriftPendingIterId = null;
    vstate.timelineSelection = { fromId: targetId, toId: targetId };
    renderTimelineBar(true);
    void vhooks.loadIterationById(targetId, true);
  });

  vdom.btnTimelineRestore?.addEventListener('click', () => {
    void vhooks.handleRestoreSelectedIteration();
  });

  vdom.btnTimelineClear?.addEventListener('click', () => {
    void vhooks.handleClearInlineTimeline();
  });

  bindTimelineThumbInteraction(vdom.timelineThumbFrom, 'from');
  bindTimelineThumbInteraction(vdom.timelineThumbTo, 'to');
}
