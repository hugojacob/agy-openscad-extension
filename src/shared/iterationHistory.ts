// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { DiffLayerVisibility, IterationStatus, IterationSummary } from './protocol.ts';

export const STANDALONE_MAX_ITERATIONS = 10;

export const DEFAULT_DIFF_LAYER_VISIBILITY: Readonly<DiffLayerVisibility> = Object.freeze({
  unchanged: true,
  added: true,
  removed: true,
});

export interface TimelineSelection {
  fromId: string;
  toId: string;
}

export interface TimelineFollowResult {
  selection: TimelineSelection;
  pendingNewId?: string;
  autoAdvanced: boolean;
  action: 'init' | 'follow_single' | 'slide_diff' | 'stay_notify';
}

export interface CompactUnifiedDiffOptions {
  fromLabel?: string;
  toLabel?: string;
  contextLines?: number;
  maxChars?: number;
}

interface UnifiedDiffEditOp {
  type: 'equal' | 'delete' | 'insert';
  text: string;
  oldLine: number;
  newLine: number;
}

const DEFAULT_UNIFIED_DIFF_CONTEXT_LINES = 2;
const DEFAULT_UNIFIED_DIFF_MAX_CHARS = 4000;
const MAX_LCS_MATRIX_CELLS = 250_000;

/**
 * Returns true when an iteration has renderable geometry and can serve as a diff operand.
 * Failed / syntax-error ticks (`status === 'error'`) are non-diffable timeline markers.
 */
export function isDiffableIteration(
  iter: Pick<IterationSummary, 'status'> | null | undefined
): boolean {
  return Boolean(iter && iter.status === 'ok');
}

/**
 * Returns true when two distinct iterations are both renderable (`status === 'ok'`)
 * and share the same dimensionality (`3d` vs `2d`).
 */
export function canDiffIterationPair(
  from: Pick<IterationSummary, 'id' | 'status' | 'mode'> | null | undefined,
  to: Pick<IterationSummary, 'id' | 'status' | 'mode'> | null | undefined
): boolean {
  if (!isDiffableIteration(from) || !isDiffableIteration(to)) {
    return false;
  }
  if (!from || !to) {
    return false;
  }
  if (from.id === to.id) {
    return false;
  }
  return from.mode === to.mode;
}

/**
 * Finds the nearest preceding diffable iteration before `targetId`, skipping intermediate
 * error ticks and (when `target` is valid) mismatched 3D/2D modes.
 */
export function findPreviousDiffableIteration(
  iterations: readonly IterationSummary[],
  targetId: string
): IterationSummary | null {
  const targetIdx = iterations.findIndex((it) => it.id === targetId);
  if (targetIdx < 1) {
    return null;
  }
  const target = iterations[targetIdx];
  const requireSameMode = target.status === 'ok';
  for (let i = targetIdx - 1; i >= 0; i--) {
    const candidate = iterations[i];
    if (!isDiffableIteration(candidate)) {
      continue;
    }
    if (requireSameMode && candidate.mode !== target.mode) {
      continue;
    }
    return candidate;
  }
  return null;
}

/**
 * Returns true when an incoming render has the exact same status and non-empty `depsSha256`
 * as the most recently recorded non-HEAD iteration, avoiding consecutive duplicate ticks
 * while still recording `v1` after a synthetic `git_head` baseline and non-consecutive reverts.
 */
export function shouldDeduplicateConsecutiveIteration(
  latest: Pick<IterationSummary, 'depsSha256' | 'status' | 'trigger'> | null | undefined,
  incoming: { depsSha256: string; status: IterationStatus }
): boolean {
  if (!latest) {
    return false;
  }
  if (latest.trigger === 'git_head') {
    return false;
  }
  const latestSha = typeof latest.depsSha256 === 'string' ? latest.depsSha256.trim() : '';
  const incomingSha = typeof incoming.depsSha256 === 'string' ? incoming.depsSha256.trim() : '';
  if (!latestSha || !incomingSha) {
    return false;
  }
  return latest.status === incoming.status && latestSha === incomingSha;
}

function findLatestDiffableIterationInList(
  iterations: readonly IterationSummary[]
): IterationSummary | null {
  for (let i = iterations.length - 1; i >= 0; i--) {
    if (isDiffableIteration(iterations[i])) {
      return iterations[i];
    }
  }
  return null;
}

/**
 * Implements Smart Follow timeline selection transitions when a new iteration arrives:
 * - Initial load: selects the new iteration in single view (`action: 'init'`).
 * - Viewing latest single (`vN`): advances to `v(N+1)` single view (`action: 'follow_single'`).
 * - Diffing up to the live tip (`vA -> vN`): slides forward to `vN -> v(N+1)` when diffable
 *   (`action: 'slide_diff'`), including smooth recovery after intermediate error ticks.
 * - Inspecting an older iteration/diff (or when the new tick is non-diffable in diff mode):
 *   stays put and exposes `pendingNewId` (`action: 'stay_notify'`), while cleanly recovering
 *   if FIFO-50 eviction removed a previously selected tick.
 */
export function resolveNextTimelineSelection(
  prevSelection: TimelineSelection | null,
  prevIterations: readonly IterationSummary[],
  nextIterations: readonly IterationSummary[],
  newIterationId: string
): TimelineFollowResult {
  if (nextIterations.length === 0) {
    return {
      selection: { fromId: '', toId: '' },
      autoAdvanced: true,
      action: 'init',
    };
  }

  const nextById = new Map<string, { iter: IterationSummary; idx: number }>();
  for (let i = 0; i < nextIterations.length; i++) {
    nextById.set(nextIterations[i].id, { iter: nextIterations[i], idx: i });
  }

  const resolvedNewId = nextById.has(newIterationId)
    ? newIterationId
    : nextIterations[nextIterations.length - 1].id;
  const newRec = nextById.get(resolvedNewId);

  if (!prevSelection || prevIterations.length === 0) {
    return {
      selection: { fromId: resolvedNewId, toId: resolvedNewId },
      autoAdvanced: true,
      action: 'init',
    };
  }

  const prevIndexById = new Map<string, number>();
  for (let i = 0; i < prevIterations.length; i++) {
    prevIndexById.set(prevIterations[i].id, i);
  }

  const prevLatest = prevIterations[prevIterations.length - 1];
  const prevLatestDiffable = findLatestDiffableIterationInList(prevIterations);
  const isPrevSingle = prevSelection.fromId === prevSelection.toId;

  let lowerId = prevSelection.fromId;
  let upperId = prevSelection.toId;
  if (!isPrevSingle) {
    const prevFromIdx = prevIndexById.get(prevSelection.fromId);
    const prevToIdx = prevIndexById.get(prevSelection.toId);
    if (prevFromIdx !== undefined && prevToIdx !== undefined) {
      if (prevFromIdx > prevToIdx) {
        lowerId = prevSelection.toId;
        upperId = prevSelection.fromId;
      }
    } else {
      const nextFromIdx = nextById.get(prevSelection.fromId)?.idx;
      const nextToIdx = nextById.get(prevSelection.toId)?.idx;
      if (nextFromIdx !== undefined && nextToIdx !== undefined && nextFromIdx > nextToIdx) {
        lowerId = prevSelection.toId;
        upperId = prevSelection.fromId;
      }
    }
  }

  const nextLowerRec = nextById.get(lowerId);
  const nextUpperRec = nextById.get(upperId);
  const hasLower = nextLowerRec !== undefined;
  const hasUpper = nextUpperRec !== undefined;
  const canRetainDiff =
    nextLowerRec !== undefined &&
    nextUpperRec !== undefined &&
    nextLowerRec.idx < nextUpperRec.idx &&
    canDiffIterationPair(nextLowerRec.iter, nextUpperRec.iter);

  const survivingDiffSingleId =
    hasUpper && isDiffableIteration(nextUpperRec?.iter)
      ? upperId
      : hasLower && isDiffableIteration(nextLowerRec?.iter)
        ? lowerId
        : hasUpper
          ? upperId
          : lowerId;

  // Deduplicated / no-op re-emit of the already-latest iteration
  if (prevLatest.id === resolvedNewId) {
    if (isPrevSingle) {
      if (upperId === resolvedNewId) {
        return {
          selection: { fromId: resolvedNewId, toId: resolvedNewId },
          autoAdvanced: false,
          action: 'follow_single',
        };
      }
      if (hasUpper) {
        return {
          selection: { fromId: lowerId, toId: upperId },
          pendingNewId: resolvedNewId,
          autoAdvanced: false,
          action: 'stay_notify',
        };
      }
      return {
        selection: { fromId: resolvedNewId, toId: resolvedNewId },
        autoAdvanced: true,
        action: 'init',
      };
    }

    if (canRetainDiff) {
      if (upperId === resolvedNewId || lowerId === resolvedNewId) {
        return {
          selection: { fromId: lowerId, toId: upperId },
          autoAdvanced: false,
          action: 'slide_diff',
        };
      }
      return {
        selection: { fromId: lowerId, toId: upperId },
        pendingNewId: resolvedNewId,
        autoAdvanced: false,
        action: 'stay_notify',
      };
    }
    if (hasLower || hasUpper) {
      if (survivingDiffSingleId === resolvedNewId) {
        return {
          selection: { fromId: resolvedNewId, toId: resolvedNewId },
          autoAdvanced: false,
          action: 'follow_single',
        };
      }
      return {
        selection: { fromId: survivingDiffSingleId, toId: survivingDiffSingleId },
        pendingNewId: resolvedNewId,
        autoAdvanced: false,
        action: 'stay_notify',
      };
    }
    return {
      selection: { fromId: resolvedNewId, toId: resolvedNewId },
      autoAdvanced: true,
      action: 'init',
    };
  }

  // Single-iteration Smart Follow
  if (isPrevSingle) {
    if (upperId === prevLatest.id) {
      return {
        selection: { fromId: resolvedNewId, toId: resolvedNewId },
        autoAdvanced: true,
        action: 'follow_single',
      };
    }
    if (hasUpper) {
      if (upperId === resolvedNewId) {
        return {
          selection: { fromId: resolvedNewId, toId: resolvedNewId },
          autoAdvanced: false,
          action: 'follow_single',
        };
      }
      return {
        selection: { fromId: lowerId, toId: upperId },
        pendingNewId: resolvedNewId,
        autoAdvanced: false,
        action: 'stay_notify',
      };
    }
    return {
      selection: { fromId: resolvedNewId, toId: resolvedNewId },
      autoAdvanced: true,
      action: 'init',
    };
  }

  // Diff-view Smart Follow
  const wasDiffingUpToTip =
    upperId === prevLatest.id ||
    (prevLatestDiffable !== null && upperId === prevLatestDiffable.id);

  if (wasDiffingUpToTip) {
    if (
      nextUpperRec !== undefined &&
      newRec !== undefined &&
      nextUpperRec.idx < newRec.idx &&
      canDiffIterationPair(nextUpperRec.iter, newRec.iter)
    ) {
      return {
        selection: { fromId: upperId, toId: resolvedNewId },
        autoAdvanced: true,
        action: 'slide_diff',
      };
    }
  }

  if (canRetainDiff) {
    if (upperId === resolvedNewId || lowerId === resolvedNewId) {
      return {
        selection: { fromId: lowerId, toId: upperId },
        autoAdvanced: false,
        action: 'slide_diff',
      };
    }
    return {
      selection: { fromId: lowerId, toId: upperId },
      pendingNewId: resolvedNewId,
      autoAdvanced: false,
      action: 'stay_notify',
    };
  }

  if (hasLower || hasUpper) {
    if (survivingDiffSingleId === resolvedNewId) {
      return {
        selection: { fromId: resolvedNewId, toId: resolvedNewId },
        autoAdvanced: false,
        action: 'follow_single',
      };
    }
    return {
      selection: { fromId: survivingDiffSingleId, toId: survivingDiffSingleId },
      pendingNewId: resolvedNewId,
      autoAdvanced: false,
      action: 'stay_notify',
    };
  }

  return {
    selection: { fromId: resolvedNewId, toId: resolvedNewId },
    autoAdvanced: true,
    action: 'init',
  };
}

function splitNormalizedDiffLines(source: string): string[] {
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) {
    return [];
  }
  const stripped = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return stripped.split('\n');
}

function truncateUnifiedDiffText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }

  const lines = text.split('\n');
  const prefixLens: number[] = new Array(lines.length);
  let running = 0;
  for (let i = 0; i < lines.length; i++) {
    running += (i === 0 ? 0 : 1) + lines[i].length;
    prefixLens[i] = running;
  }

  // Try full line-count truncation marker first (largest k < lines.length that fits)
  for (let k = lines.length - 1; k >= 1; k--) {
    const omitted = lines.length - k;
    const marker = `\n... (${omitted} more line${omitted === 1 ? '' : 's'} truncated)`;
    if (prefixLens[k - 1] + marker.length <= maxChars) {
      return `${lines.slice(0, k).join('\n')}${marker}`;
    }
  }

  // Fallback to shorter marker when budget is tight
  const shortMarker = '\n... (truncated)';
  for (let k = lines.length - 1; k >= 1; k--) {
    if (prefixLens[k - 1] + shortMarker.length <= maxChars) {
      return `${lines.slice(0, k).join('\n')}${shortMarker}`;
    }
  }

  let cut = maxChars;
  if (cut > 0) {
    const lastCode = text.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut--;
    }
  }
  return text.slice(0, cut);
}

function sanitizeUnifiedDiffLabel(label: string | undefined, fallback: string): string {
  if (typeof label !== 'string') {
    return fallback;
  }
  const cleaned = label.replace(/[\r\n]+/g, ' ').trim();
  return cleaned || fallback;
}

/**
 * Computes a compact GNU-style unified diff (`---`/`+++`/`@@`) between two `.scad` sources,
 * using common prefix/suffix trimming + bounded LCS (with linear fallback on huge rewrites)
 * and strict `result.length <= maxChars` bounding.
 *
 * Option edge-case semantics:
 * - `maxChars`: non-positive values (including `0`, negative numbers, `-Infinity`, and values `< 1`)
 *   return `""`; `+Infinity` and `NaN` are bounded to `DEFAULT_UNIFIED_DIFF_MAX_CHARS` (4000) so
 *   compact diffs remain size-safe for model context injection.
 * - `contextLines`: non-positive values (including `-Infinity`) clamp to `0`; `+Infinity` includes
 *   full file context; `NaN` defaults to `2`.
 * - `fromLabel` / `toLabel`: `\r`/`\n` sequences are collapsed to spaces to prevent header injection.
 */
export function computeCompactUnifiedDiff(
  fromSource: string,
  toSource: string,
  options?: CompactUnifiedDiffOptions
): string {
  const fromLabel = sanitizeUnifiedDiffLabel(options?.fromLabel, 'before.scad');
  const toLabel = sanitizeUnifiedDiffLabel(options?.toLabel, 'after.scad');

  const rawMaxChars = options?.maxChars;
  let maxChars = DEFAULT_UNIFIED_DIFF_MAX_CHARS;
  if (typeof rawMaxChars === 'number' && !Number.isNaN(rawMaxChars)) {
    if (rawMaxChars <= 0) {
      return '';
    }
    if (Number.isFinite(rawMaxChars)) {
      maxChars = Math.floor(rawMaxChars);
      if (maxChars <= 0) {
        return '';
      }
    } else {
      maxChars = DEFAULT_UNIFIED_DIFF_MAX_CHARS;
    }
  }

  const fromLines = splitNormalizedDiffLines(fromSource);
  const toLines = splitNormalizedDiffLines(toSource);

  const rawContext = options?.contextLines;
  let contextLines = DEFAULT_UNIFIED_DIFF_CONTEXT_LINES;
  if (typeof rawContext === 'number' && !Number.isNaN(rawContext)) {
    if (rawContext <= 0) {
      contextLines = 0;
    } else if (Number.isFinite(rawContext)) {
      contextLines = Math.floor(rawContext);
    } else {
      contextLines = Math.max(fromLines.length, toLines.length);
    }
  }

  let prefix = 0;
  while (
    prefix < fromLines.length &&
    prefix < toLines.length &&
    fromLines[prefix] === toLines[prefix]
  ) {
    prefix++;
  }

  if (prefix === fromLines.length && prefix === toLines.length) {
    return '';
  }

  let suffix = 0;
  while (
    suffix < fromLines.length - prefix &&
    suffix < toLines.length - prefix &&
    fromLines[fromLines.length - 1 - suffix] === toLines[toLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midFrom = fromLines.slice(prefix, fromLines.length - suffix);
  const midTo = toLines.slice(prefix, toLines.length - suffix);

  const ops: UnifiedDiffEditOp[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', text: fromLines[i], oldLine, newLine });
    oldLine++;
    newLine++;
  }

  const m = midFrom.length;
  const n = midTo.length;

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'insert', text: midTo[j], oldLine, newLine });
      newLine++;
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'delete', text: midFrom[i], oldLine, newLine });
      oldLine++;
    }
  } else if (m * n <= MAX_LCS_MATRIX_CELLS) {
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (midFrom[i] === midTo[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midFrom[i] === midTo[j]) {
        ops.push({ type: 'equal', text: midFrom[i], oldLine, newLine });
        oldLine++;
        newLine++;
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ type: 'delete', text: midFrom[i], oldLine, newLine });
        oldLine++;
        i++;
      } else {
        ops.push({ type: 'insert', text: midTo[j], oldLine, newLine });
        newLine++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', text: midFrom[i], oldLine, newLine });
      oldLine++;
      i++;
    }
    while (j < n) {
      ops.push({ type: 'insert', text: midTo[j], oldLine, newLine });
      newLine++;
      j++;
    }
  } else {
    // Bounded linear fallback for massive full-file rewrites
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'delete', text: midFrom[i], oldLine, newLine });
      oldLine++;
    }
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'insert', text: midTo[j], oldLine, newLine });
      newLine++;
    }
  }

  const suffixStart = fromLines.length - suffix;
  for (let i = suffixStart; i < fromLines.length; i++) {
    ops.push({ type: 'equal', text: fromLines[i], oldLine, newLine });
    oldLine++;
    newLine++;
  }

  // Group changed op indices into merged context hunks
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'equal') {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) {
    return '';
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const changeIdx of changeIndices) {
    const start = Math.max(0, changeIdx - contextLines);
    const end = Math.min(ops.length - 1, changeIdx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      if (end > prev.end) {
        prev.end = end;
      }
    } else {
      hunks.push({ start, end });
    }
  }

  // Precompute cumulative old/new line counts before each op for exact 0-count hunk starts
  const oldCountBefore: number[] = new Array(ops.length + 1);
  const newCountBefore: number[] = new Array(ops.length + 1);
  oldCountBefore[0] = 0;
  newCountBefore[0] = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    oldCountBefore[idx + 1] = oldCountBefore[idx] + (op.type !== 'insert' ? 1 : 0);
    newCountBefore[idx + 1] = newCountBefore[idx] + (op.type !== 'delete' ? 1 : 0);
  }

  const outLines: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let firstOldLine = -1;
    let firstNewLine = -1;

    for (let idx = hunk.start; idx <= hunk.end; idx++) {
      const op = ops[idx];
      if (op.type !== 'insert') {
        if (firstOldLine === -1) firstOldLine = op.oldLine;
        oldCount++;
      }
      if (op.type !== 'delete') {
        if (firstNewLine === -1) firstNewLine = op.newLine;
        newCount++;
      }
    }

    const hunkOldStart = oldCount > 0 ? firstOldLine : oldCountBefore[hunk.start];
    const hunkNewStart = newCount > 0 ? firstNewLine : newCountBefore[hunk.start];
    outLines.push(`@@ -${hunkOldStart},${oldCount} +${hunkNewStart},${newCount} @@`);

    for (let idx = hunk.start; idx <= hunk.end; idx++) {
      const op = ops[idx];
      if (op.type === 'equal') {
        outLines.push(` ${op.text}`);
      } else if (op.type === 'delete') {
        outLines.push(`-${op.text}`);
      } else {
        outLines.push(`+${op.text}`);
      }
    }
  }

  return truncateUnifiedDiffText(outLines.join('\n'), maxChars);
}

/**
 * Selects up to `STANDALONE_MAX_ITERATIONS` (10) chronological timeline entries for
 * standalone offline CLI HTML embedding while always preserving any requested `activeIds`
 * (e.g. active diff endpoints or `git_head`) and filling remaining slots with the latest entries.
 */
export function selectStandaloneTimelineEntries<T extends { id: string }>(
  entries: readonly T[],
  activeIds?: readonly string[],
  maxCount?: number
): T[] {
  let cap: number;
  if (maxCount === undefined || Number.isNaN(maxCount)) {
    cap = STANDALONE_MAX_ITERATIONS;
  } else if (maxCount <= 0) {
    return [];
  } else {
    cap = Math.min(STANDALONE_MAX_ITERATIONS, Math.floor(maxCount));
  }

  if (cap <= 0 || entries.length === 0) {
    return [];
  }

  if (entries.length <= cap) {
    return [...entries];
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    indexById.set(entries[i].id, i);
  }

  const activeIndexSet = new Set<number>();
  if (activeIds) {
    for (const id of activeIds) {
      const idx = indexById.get(id);
      if (idx !== undefined) {
        activeIndexSet.add(idx);
      }
    }
  }

  let validActiveIndices = [...activeIndexSet].sort((a, b) => a - b);
  if (validActiveIndices.length > cap) {
    validActiveIndices = validActiveIndices.slice(-cap);
  }

  const selectedIndices = new Set<number>(validActiveIndices);
  for (let i = entries.length - 1; i >= 0 && selectedIndices.size < cap; i--) {
    selectedIndices.add(i);
  }

  return [...selectedIndices]
    .sort((a, b) => a - b)
    .map((idx) => entries[idx]);
}

export interface VerticalCompareIndices {
  /** Target / newer iteration index in descending display list (strictly < fromDescIdx) */
  toDescIdx: number;
  /** Base / older iteration index in descending display list (strictly > toDescIdx) */
  fromDescIdx: number;
}

/**
 * Returns timeline iterations in newest-first vertical drawer display order:
 * latest iteration (`vN`) at index `0`, descending down to `v1` and optional `git_head` at the bottom.
 */
export function toDisplayDescendingIterations(
  iterations: readonly IterationSummary[]
): IterationSummary[] {
  return [...iterations].reverse();
}

/**
 * Counts how many iterations in the timeline are diffable (`status === 'ok'`).
 */
export function countDiffableIterations(iterations: readonly IterationSummary[]): number {
  let count = 0;
  for (const it of iterations) {
    if (isDiffableIteration(it)) {
      count++;
    }
  }
  return count;
}

/**
 * Finds the next diffable (`status === 'ok'`) index in a descending display list
 * stepping by `dir` (`+1` = older / downward, `-1` = newer / upward).
 */
export function findNextDiffableDescIndex(
  descIterations: readonly IterationSummary[],
  startDescIdx: number,
  dir: 1 | -1
): number {
  for (let i = startDescIdx + dir; i >= 0 && i < descIterations.length; i += dir) {
    if (isDiffableIteration(descIterations[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Resolves a valid, strictly separated Compare pair (`toDescIdx < fromDescIdx`,
 * meaning Target `B` is strictly newer than Base `A`) anchored on `anchorDescIdx`.
 * Returns `null` when fewer than 2 diffable iterations exist.
 */
export function findDistinctComparePairForAnchor(
  descIterations: readonly IterationSummary[],
  anchorDescIdx: number
): VerticalCompareIndices | null {
  let anchor = anchorDescIdx;
  if (anchor < 0 || anchor >= descIterations.length || !isDiffableIteration(descIterations[anchor])) {
    anchor = descIterations.findIndex((it) => isDiffableIteration(it));
    if (anchor < 0) {
      return null;
    }
  }

  const older = findNextDiffableDescIndex(descIterations, anchor, 1);
  if (older !== -1) {
    return { toDescIdx: anchor, fromDescIdx: older };
  }

  const newer = findNextDiffableDescIndex(descIterations, anchor, -1);
  if (newer !== -1) {
    return { toDescIdx: newer, fromDescIdx: anchor };
  }

  return null;
}

/**
 * Enforces the strict non-overlap invariant for the vertical dual-thumb Compare slider:
 * `B` (`toDescIdx`) must stay strictly above `A` (`fromDescIdx`), so `toDescIdx < fromDescIdx`
 * and both endpoints must be diffable (`status === 'ok'`).
 *
 * Returns the clamped index for the dragged handle (`candidateDescIdx`), or `-1` if no
 * legal distinct position exists.
 */
export function clampVerticalCompareDragIndex(
  descIterations: readonly IterationSummary[],
  candidateDescIdx: number,
  currentToDescIdx: number,
  currentFromDescIdx: number,
  which: 'to' | 'from'
): number {
  if (candidateDescIdx < 0 || candidateDescIdx >= descIterations.length) {
    return -1;
  }

  if (which === 'to') {
    // Target (B) must stay strictly above Base (A): idx < currentFromDescIdx
    if (candidateDescIdx < currentFromDescIdx && isDiffableIteration(descIterations[candidateDescIdx])) {
      return candidateDescIdx;
    }
    // Clamp to the nearest diffable index strictly above currentFromDescIdx
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < currentFromDescIdx && i < descIterations.length; i++) {
      if (!isDiffableIteration(descIterations[i])) continue;
      const dist = Math.abs(i - candidateDescIdx);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    return best;
  }

  // Base (A) must stay strictly below Target (B): idx > currentToDescIdx
  if (candidateDescIdx > currentToDescIdx && isDiffableIteration(descIterations[candidateDescIdx])) {
    return candidateDescIdx;
  }
  let best = -1;
  let bestDist = Infinity;
  for (let i = Math.max(0, currentToDescIdx + 1); i < descIterations.length; i++) {
    if (!isDiffableIteration(descIterations[i])) continue;
    const dist = Math.abs(i - candidateDescIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/**
 * Formats an iteration timestamp into a concise relative string for History drawer cards.
 */
export function formatRelativeTimestamp(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

/**
 * Formats a concise human-readable trigger badge for History drawer cards.
 */
export function formatIterationTriggerBadge(trigger: IterationSummary['trigger']): string {
  switch (trigger) {
    case 'llm':
      return 'LLM';
    case 'manual':
      return 'Manual';
    case 'customizer_save':
      return 'Saved';
    case 'git_head':
      return 'Git';
    default:
      return 'Render';
  }
}

/**
 * Formats a concise geometry/triangle delta string comparing an iteration against the
 * previous diffable iteration in the timeline.
 */
export function formatIterationCardDelta(
  current: IterationSummary,
  previousDiffable?: IterationSummary
): string {
  if (current.status === 'error') {
    return 'Failed';
  }
  if (current.mode === '2d') {
    return '2D SVG';
  }
  const curTris = current.triangleCount;
  if (typeof curTris !== 'number' || !Number.isFinite(curTris)) {
    return '3D';
  }
  const prevTris = previousDiffable?.triangleCount;
  if (
    previousDiffable &&
    previousDiffable.mode === '3d' &&
    typeof prevTris === 'number' &&
    Number.isFinite(prevTris)
  ) {
    const delta = curTris - prevTris;
    if (delta === 0) {
      return `${curTris.toLocaleString()} tris`;
    }
    return `${delta > 0 ? '+' : ''}${delta.toLocaleString()} tris`;
  }
  return `${curTris.toLocaleString()} tris`;
}

