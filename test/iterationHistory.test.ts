// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  areParameterValuesEqual,
  buildIterationParameterSnapshot,
  canDiffIterationPair,
  clampVerticalCompareDragIndex,
  computeCompactUnifiedDiff,
  countDiffableIterations,
  DEFAULT_DIFF_LAYER_VISIBILITY,
  diffIterationParameters,
  findDistinctComparePairForAnchor,
  findNextDiffableDescIndex,
  findPreviousDiffableIteration,
  formatIterationCardDelta,
  formatIterationTriggerBadge,
  formatParameterStateValue,
  formatRelativeTimestamp,
  generateFallbackIterationDescription,
  isDiffableIteration,
  MAX_ITERATION_DESCRIPTION_CHARS,
  normalizeIterationDescription,
  resolveNextTimelineSelection,
  selectStandaloneTimelineEntries,
  shouldDeduplicateConsecutiveIteration,
  STANDALONE_MAX_ITERATIONS,
  toDisplayDescendingIterations,
} from '../src/shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../src/shared/openscadParser.ts';
import type { IterationSummary } from '../src/shared/protocol.ts';

function makeIter(
  index: number,
  overrides: Partial<IterationSummary> = {}
): IterationSummary {
  const isHead = index === 0;
  return {
    id: isHead ? 'git_head' : `v${index}`,
    index,
    label: isHead ? 'HEAD' : `v${index}`,
    timestamp: 1_700_000_000_000 + index * 1000,
    trigger: isHead ? 'git_head' : 'llm',
    status: 'ok',
    mode: '3d',
    depsSha256: `sha_${index}`,
    displayName: 'part.scad',
    triangleCount: 12,
    hasCachedMesh: true,
    ...overrides,
  };
}

test('isDiffableIteration, canDiffIterationPair, and findPreviousDiffableIteration enforce ok-status and mode compatibility', () => {
  assert.deepEqual(DEFAULT_DIFF_LAYER_VISIBILITY, {
    unchanged: true,
    added: true,
    removed: true,
  });
  assert.equal(Object.isFrozen(DEFAULT_DIFF_LAYER_VISIBILITY), true);

  const head = makeIter(0);
  const v1 = makeIter(1, { trigger: 'llm' });
  const v2Err = makeIter(2, { status: 'error', errorSummary: 'syntax error', hasCachedMesh: false });
  const v3Manual = makeIter(3, { trigger: 'manual' });
  const v4Custom = makeIter(4, { trigger: 'customizer_save', mode: '2d' });
  const v5TwoD = makeIter(5, { mode: '2d' });

  assert.equal(isDiffableIteration(head), true);
  assert.equal(isDiffableIteration(v1), true);
  assert.equal(isDiffableIteration(v3Manual), true);
  assert.equal(isDiffableIteration(v4Custom), true);
  assert.equal(isDiffableIteration(v2Err), false);
  assert.equal(isDiffableIteration(null), false);
  assert.equal(isDiffableIteration(undefined), false);

  assert.equal(canDiffIterationPair(head, v3Manual), true);
  assert.equal(canDiffIterationPair(v1, v3Manual), true);
  assert.equal(canDiffIterationPair(v4Custom, v5TwoD), true);
  assert.equal(canDiffIterationPair(v1, v1), false);
  assert.equal(canDiffIterationPair(v2Err, v3Manual), false);
  assert.equal(canDiffIterationPair(v1, v2Err), false);
  assert.equal(canDiffIterationPair(v3Manual, v4Custom), false);
  assert.equal(canDiffIterationPair(null, v1), false);

  const timeline = [head, v1, v2Err, v3Manual, v4Custom, v5TwoD];
  assert.equal(findPreviousDiffableIteration(timeline, 'v3')?.id, 'v1');
  assert.equal(findPreviousDiffableIteration(timeline, 'v1')?.id, 'git_head');
  assert.equal(findPreviousDiffableIteration(timeline, 'git_head'), null);
  assert.equal(findPreviousDiffableIteration(timeline, 'v5')?.id, 'v4');
  // v4 is 2d, preceded only by 3d ok ticks -> no mode-compatible previous diffable tick
  assert.equal(findPreviousDiffableIteration(timeline, 'v4'), null);
  // Error tick finds nearest preceding ok tick regardless of mode
  assert.equal(findPreviousDiffableIteration(timeline, 'v2')?.id, 'v1');
  assert.equal(findPreviousDiffableIteration(timeline, 'missing'), null);
});

test('shouldDeduplicateConsecutiveIteration deduplicates consecutive identical hashes while preserving v1 after HEAD and non-consecutive reverts', () => {
  const head = makeIter(0, { depsSha256: 'hash_A', trigger: 'git_head', status: 'ok' });
  const v1 = makeIter(1, { depsSha256: 'hash_A', status: 'ok' });
  const v2 = makeIter(2, { depsSha256: 'hash_B', status: 'ok' });
  const v3Err = makeIter(3, { depsSha256: 'hash_B', status: 'error' });

  assert.equal(
    shouldDeduplicateConsecutiveIteration(null, { depsSha256: 'hash_A', status: 'ok' }),
    false
  );
  assert.equal(
    shouldDeduplicateConsecutiveIteration(undefined, { depsSha256: 'hash_A', status: 'ok' }),
    false
  );
  // Never swallow v1 against synthetic Git HEAD baseline
  assert.equal(
    shouldDeduplicateConsecutiveIteration(head, { depsSha256: 'hash_A', status: 'ok' }),
    false
  );
  // Identical consecutive hash + same status -> deduplicate
  assert.equal(
    shouldDeduplicateConsecutiveIteration(v1, { depsSha256: 'hash_A', status: 'ok' }),
    true
  );
  assert.equal(
    shouldDeduplicateConsecutiveIteration(v3Err, { depsSha256: 'hash_B', status: 'error' }),
    true
  );
  // Different hash (including revert back to hash_A after hash_B) -> record new iteration
  assert.equal(
    shouldDeduplicateConsecutiveIteration(v2, { depsSha256: 'hash_A', status: 'ok' }),
    false
  );
  // Same hash but status flipped ok <-> error -> record new iteration
  assert.equal(
    shouldDeduplicateConsecutiveIteration(v2, { depsSha256: 'hash_B', status: 'error' }),
    false
  );
  assert.equal(
    shouldDeduplicateConsecutiveIteration(v3Err, { depsSha256: 'hash_B', status: 'ok' }),
    false
  );
  // Empty/missing hashes are never blindly deduplicated
  assert.equal(
    shouldDeduplicateConsecutiveIteration(
      makeIter(4, { depsSha256: '' }),
      { depsSha256: '', status: 'ok' }
    ),
    false
  );
});

test('resolveNextTimelineSelection initializes and smart-follows single latest iterations including error ticks and dedup re-emits', () => {
  const v1 = makeIter(1);
  const v2 = makeIter(2);
  const v3 = makeIter(3);
  const v4Err = makeIter(4, { status: 'error', errorSummary: 'parse error' });
  const v5 = makeIter(5);

  const initRes = resolveNextTimelineSelection(null, [], [v1], 'v1');
  assert.deepEqual(initRes, {
    selection: { fromId: 'v1', toId: 'v1' },
    autoAdvanced: true,
    action: 'init',
  });

  const followOk = resolveNextTimelineSelection(
    { fromId: 'v2', toId: 'v2' },
    [v1, v2],
    [v1, v2, v3],
    'v3'
  );
  assert.deepEqual(followOk, {
    selection: { fromId: 'v3', toId: 'v3' },
    autoAdvanced: true,
    action: 'follow_single',
  });

  // Live single view advances onto error tick so user sees failure immediately
  const followErr = resolveNextTimelineSelection(
    { fromId: 'v3', toId: 'v3' },
    [v1, v2, v3],
    [v1, v2, v3, v4Err],
    'v4'
  );
  assert.deepEqual(followErr, {
    selection: { fromId: 'v4', toId: 'v4' },
    autoAdvanced: true,
    action: 'follow_single',
  });

  // Then advances cleanly to fixed v5
  const recoverFromErr = resolveNextTimelineSelection(
    { fromId: 'v4', toId: 'v4' },
    [v1, v2, v3, v4Err],
    [v1, v2, v3, v4Err, v5],
    'v5'
  );
  assert.deepEqual(recoverFromErr, {
    selection: { fromId: 'v5', toId: 'v5' },
    autoAdvanced: true,
    action: 'follow_single',
  });

  // Dedup re-emit while already on latest single v5 -> no-op without pendingNewId
  const dedupSingle = resolveNextTimelineSelection(
    { fromId: 'v5', toId: 'v5' },
    [v1, v2, v3, v4Err, v5],
    [v1, v2, v3, v4Err, v5],
    'v5'
  );
  assert.deepEqual(dedupSingle, {
    selection: { fromId: 'v5', toId: 'v5' },
    autoAdvanced: false,
    action: 'follow_single',
  });
});

test('resolveNextTimelineSelection slides active live diffs forward, skips error/mode-mismatch ticks, and resumes after error recovery', () => {
  const head = makeIter(0);
  const v1 = makeIter(1);
  const v2 = makeIter(2);
  const v3 = makeIter(3);
  const v4 = makeIter(4);

  const slideLive = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v3' },
    [v1, v2, v3],
    [v1, v2, v3, v4],
    'v4'
  );
  assert.deepEqual(slideLive, {
    selection: { fromId: 'v3', toId: 'v4' },
    autoAdvanced: true,
    action: 'slide_diff',
  });

  const slideFromHead = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [head, v1],
    [head, v1, v2],
    'v2'
  );
  assert.deepEqual(slideFromHead, {
    selection: { fromId: 'v1', toId: 'v2' },
    autoAdvanced: true,
    action: 'slide_diff',
  });

  // Reversed selection normalizes so upper tip v3 becomes new baseline
  const slideReversed = resolveNextTimelineSelection(
    { fromId: 'v3', toId: 'v1' },
    [v1, v2, v3],
    [v1, v2, v3, v4],
    'v4'
  );
  assert.deepEqual(slideReversed, {
    selection: { fromId: 'v3', toId: 'v4' },
    autoAdvanced: true,
    action: 'slide_diff',
  });

  // Error tick arriving during active diff must NOT corrupt diff selection
  const v3Err = makeIter(3, { status: 'error', errorSummary: 'syntax error' });
  const onErrorInDiff = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2],
    [v1, v2, v3Err],
    'v3'
  );
  assert.deepEqual(onErrorInDiff, {
    selection: { fromId: 'v1', toId: 'v2' },
    pendingNewId: 'v3',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Post-error recovery: v4 (ok) arrives after v3 (error) -> slides smoothly from v2 -> v4
  const afterErrorRecovery = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3Err],
    [v1, v2, v3Err, v4],
    'v4'
  );
  assert.deepEqual(afterErrorRecovery, {
    selection: { fromId: 'v2', toId: 'v4' },
    autoAdvanced: true,
    action: 'slide_diff',
  });

  // Mode mismatch guard: 3d diff + incoming 2d tick -> stay_notify
  const v3TwoD = makeIter(3, { mode: '2d' });
  const onModeMismatch = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2],
    [v1, v2, v3TwoD],
    'v3'
  );
  assert.deepEqual(onModeMismatch, {
    selection: { fromId: 'v1', toId: 'v2' },
    pendingNewId: 'v3',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Dedup re-emit while already diffing up to tip v2 -> preserve diff with no pending pill
  const dedupDiff = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2],
    [v1, v2],
    'v2'
  );
  assert.deepEqual(dedupDiff, {
    selection: { fromId: 'v1', toId: 'v2' },
    autoAdvanced: false,
    action: 'slide_diff',
  });
});

test('resolveNextTimelineSelection preserves older inspection views with stay_notify and recovers cleanly from FIFO-50 eviction', () => {
  const head = makeIter(0);
  const v1 = makeIter(1);
  const v2 = makeIter(2);
  const v3 = makeIter(3);
  const v4 = makeIter(4);
  const v5 = makeIter(5);

  const stayOldSingle = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v1' },
    [head, v1, v2, v3],
    [head, v1, v2, v3, v4],
    'v4'
  );
  assert.deepEqual(stayOldSingle, {
    selection: { fromId: 'v1', toId: 'v1' },
    pendingNewId: 'v4',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  const stayHead = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'git_head' },
    [head, v1, v2, v3],
    [head, v1, v2, v3, v4],
    'v4'
  );
  assert.deepEqual(stayHead, {
    selection: { fromId: 'git_head', toId: 'git_head' },
    pendingNewId: 'v4',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  const stayOldDiff = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3, v4],
    [v1, v2, v3, v4, v5],
    'v5'
  );
  assert.deepEqual(stayOldDiff, {
    selection: { fromId: 'v1', toId: 'v2' },
    pendingNewId: 'v5',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // FIFO-50 eviction of single inspected tick v1 -> re-initialize on v51 (no dangling ID)
  const prev50 = Array.from({ length: 50 }, (_, idx) => makeIter(idx + 1));
  const next50 = [...prev50.slice(1), makeIter(51)];
  const evictedSingle = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v1' },
    prev50,
    next50,
    'v51'
  );
  assert.deepEqual(evictedSingle, {
    selection: { fromId: 'v51', toId: 'v51' },
    autoAdvanced: true,
    action: 'init',
  });

  // Partial FIFO-50 eviction of diff { v1, v5 } where v1 is evicted and v5 survives
  const evictedHalfDiff = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v5' },
    prev50,
    next50,
    'v51'
  );
  assert.deepEqual(evictedHalfDiff, {
    selection: { fromId: 'v5', toId: 'v5' },
    pendingNewId: 'v51',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Complete timeline replacement where neither diff endpoint survives
  const fullyReplaced = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3],
    [v4, v5],
    'v5'
  );
  assert.deepEqual(fullyReplaced, {
    selection: { fromId: 'v5', toId: 'v5' },
    autoAdvanced: true,
    action: 'init',
  });
});

test('computeCompactUnifiedDiff produces accurate unified diffs, handles edge inputs, hunk merging, and strict maxChars caps', () => {
  // Identical, CRLF-only, and trailing-newline-only differences return ""
  assert.equal(computeCompactUnifiedDiff('cube(10);\n', 'cube(10);\n'), '');
  assert.equal(computeCompactUnifiedDiff('a\r\nb\r\n', 'a\nb\n'), '');
  assert.equal(computeCompactUnifiedDiff('a\nb', 'a\nb\n'), '');
  assert.equal(computeCompactUnifiedDiff('', ''), '');

  // Single-line replacement with custom labels and exact GNU hunk header
  const fromSrc = ['wall = 2;', 'width = 20;', 'height = 10;', 'cube([width, height, wall]);'].join('\n');
  const toSrc = ['wall = 2;', 'width = 20;', 'height = 15;', 'cube([width, height, wall]);'].join('\n');
  const singleDiff = computeCompactUnifiedDiff(fromSrc, toSrc, {
    fromLabel: 'v2',
    toLabel: 'v5',
    contextLines: 1,
  });
  assert.equal(
    singleDiff,
    [
      '--- v2',
      '+++ v5',
      '@@ -2,3 +2,3 @@',
      ' width = 20;',
      '-height = 10;',
      '+height = 15;',
      ' cube([width, height, wall]);',
    ].join('\n')
  );

  // Empty -> non-empty and non-empty -> empty
  const addedAll = computeCompactUnifiedDiff('', 'a = 1;\nb = 2;\n', {
    fromLabel: 'empty.scad',
    toLabel: 'new.scad',
  });
  assert.ok(addedAll.includes('@@ -0,0 +1,2 @@'), addedAll);
  assert.ok(addedAll.includes('+a = 1;\n+b = 2;'), addedAll);

  const deletedAll = computeCompactUnifiedDiff('a = 1;\nb = 2;\n', '', {
    fromLabel: 'old.scad',
    toLabel: 'empty.scad',
  });
  assert.ok(deletedAll.includes('@@ -1,2 +0,0 @@'), deletedAll);
  assert.ok(deletedAll.includes('-a = 1;\n-b = 2;'), deletedAll);

  // Zero-context insertion preserves preceding line number
  const zeroCtxInsert = computeCompactUnifiedDiff('a\nb\nc\n', 'a\nb\nX\nc\n', {
    contextLines: 0,
  });
  assert.ok(zeroCtxInsert.includes('@@ -2,0 +3,1 @@'), zeroCtxInsert);
  assert.ok(!zeroCtxInsert.split('\n').some((line) => line.startsWith(' ')));

  // Distant changes produce 2 hunks; close changes merge into 1 hunk
  const baseLines = Array.from({ length: 14 }, (_, i) => `line_${i + 1} = ${i + 1};`);
  const distantLines = [...baseLines];
  distantLines[1] = 'line_2 = 999;';
  distantLines[12] = 'line_13 = 888;';
  const distantDiff = computeCompactUnifiedDiff(baseLines.join('\n'), distantLines.join('\n'), {
    contextLines: 1,
  });
  const distantHunks = distantDiff.match(/^@@ /gm) ?? [];
  assert.equal(distantHunks.length, 2);

  const closeLines = [...baseLines];
  closeLines[2] = 'line_3 = 999;';
  closeLines[4] = 'line_5 = 888;';
  const closeDiff = computeCompactUnifiedDiff(baseLines.join('\n'), closeLines.join('\n'), {
    contextLines: 2,
  });
  const closeHunks = closeDiff.match(/^@@ /gm) ?? [];
  assert.equal(closeHunks.length, 1);

  // Strict maxChars invariant for normal, tight, tiny, and zero budgets
  for (const budget of [0, 1, 15, 50, 120, 200]) {
    const capped = computeCompactUnifiedDiff(baseLines.join('\n'), distantLines.join('\n'), {
      maxChars: budget,
    });
    assert.ok(
      capped.length <= budget,
      `Expected length <= ${budget}, got ${capped.length}`
    );
    if (budget === 0) {
      assert.equal(capped, '');
    }
    if (budget === 120) {
      assert.ok(capped.includes('truncated'), `Expected truncation marker in:\n${capped}`);
    }
  }

  // Huge full rewrite (600 -> 600 completely different lines, > MAX_LCS_MATRIX_CELLS) hits linear fallback
  const bigFrom = Array.from({ length: 600 }, (_, i) => `old_part_${i}();`).join('\n');
  const bigTo = Array.from({ length: 600 }, (_, i) => `new_part_${i}();`).join('\n');
  const bigDiff = computeCompactUnifiedDiff(bigFrom, bigTo, { maxChars: 500 });
  assert.ok(bigDiff.length > 0 && bigDiff.length <= 500);
  assert.ok(bigDiff.includes('@@ -1,600 +1,600 @@'), bigDiff);
  assert.ok(bigDiff.includes('truncated'), bigDiff);
});

test('selectStandaloneTimelineEntries enforces the 10-iteration cap while preserving active endpoints and chronological order', () => {
  assert.equal(STANDALONE_MAX_ITERATIONS, 10);

  const small = Array.from({ length: 6 }, (_, i) => ({ id: `v${i + 1}`, idx: i + 1 }));
  const smallCopy = selectStandaloneTimelineEntries(small);
  assert.deepEqual(smallCopy, small);
  assert.notEqual(smallCopy, small);

  const twentyFive = Array.from({ length: 25 }, (_, i) => ({ id: `v${i + 1}`, idx: i + 1 }));

  // No activeIds -> latest 10 (v16..v25)
  const latestTen = selectStandaloneTimelineEntries(twentyFive);
  assert.equal(latestTen.length, 10);
  assert.deepEqual(
    latestTen.map((e) => e.id),
    ['v16', 'v17', 'v18', 'v19', 'v20', 'v21', 'v22', 'v23', 'v24', 'v25']
  );

  // Active diff endpoints preserved in ascending chronological order
  const withEndpoints = selectStandaloneTimelineEntries(twentyFive, ['v2', 'v25']);
  assert.equal(withEndpoints.length, 10);
  assert.deepEqual(
    withEndpoints.map((e) => e.id),
    ['v2', 'v17', 'v18', 'v19', 'v20', 'v21', 'v22', 'v23', 'v24', 'v25']
  );

  // Git HEAD + older iteration preserved alongside latest 8
  const withHeadList = [{ id: 'git_head' }, ...Array.from({ length: 19 }, (_, i) => ({ id: `v${i + 1}` }))];
  const withHeadSelected = selectStandaloneTimelineEntries(withHeadList, ['git_head', 'v3']);
  assert.equal(withHeadSelected.length, 10);
  assert.deepEqual(
    withHeadSelected.map((e) => e.id),
    ['git_head', 'v3', 'v12', 'v13', 'v14', 'v15', 'v16', 'v17', 'v18', 'v19']
  );

  // Duplicate and unknown activeIds ignored cleanly
  const dedupActive = selectStandaloneTimelineEntries(twentyFive, [
    'missing',
    'v4',
    'v4',
    'also_missing',
  ]);
  assert.equal(dedupActive.length, 10);
  assert.equal(dedupActive[0].id, 'v4');
  assert.equal(dedupActive[9].id, 'v25');

  // Excess activeIds (> 10) keeps rightmost 10 in chronological order
  const manyActive = selectStandaloneTimelineEntries(
    twentyFive,
    Array.from({ length: 15 }, (_, i) => `v${i + 1}`)
  );
  assert.equal(manyActive.length, 10);
  assert.deepEqual(
    manyActive.map((e) => e.id),
    ['v6', 'v7', 'v8', 'v9', 'v10', 'v11', 'v12', 'v13', 'v14', 'v15']
  );

  // maxCount clamping: >10 hard-clamps to 10; 4 -> 4; 0 / -1 / 0.5 -> []; NaN -> 10
  assert.equal(selectStandaloneTimelineEntries(twentyFive, undefined, 20).length, 10);
  assert.equal(selectStandaloneTimelineEntries(twentyFive, undefined, Infinity).length, 10);
  assert.equal(selectStandaloneTimelineEntries(twentyFive, undefined, Number.NaN).length, 10);
  assert.deepEqual(
    selectStandaloneTimelineEntries(twentyFive, ['v2'], 4).map((e) => e.id),
    ['v2', 'v23', 'v24', 'v25']
  );
  assert.deepEqual(selectStandaloneTimelineEntries(twentyFive, ['v2'], 0), []);
  assert.deepEqual(selectStandaloneTimelineEntries(twentyFive, ['v2'], -1), []);
  assert.deepEqual(selectStandaloneTimelineEntries(twentyFive, ['v2'], 0.5), []);
});

test('regression C1-D1: resolveNextTimelineSelection never emits self-referential pendingNewId or dangling IDs on empty timelines', () => {
  const head = makeIter(0);
  const v1 = makeIter(1);
  const v2 = makeIter(2);
  const v3 = makeIter(3);

  // 1a. Dedup re-emit when git_head disappears from diff { git_head, v1 } -> collapse to follow_single v1 (no pendingNewId)
  const dedupHeadGone = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [head, v1],
    [v1],
    'v1'
  );
  assert.deepEqual(dedupHeadGone, {
    selection: { fromId: 'v1', toId: 'v1' },
    autoAdvanced: false,
    action: 'follow_single',
  });
  assert.equal(dedupHeadGone.pendingNewId, undefined);

  // 1b. Non-dedup partial eviction where surviving diff endpoint equals resolvedNewId
  const partialEvictResolved = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3],
    [v2],
    'v3'
  );
  assert.deepEqual(partialEvictResolved, {
    selection: { fromId: 'v2', toId: 'v2' },
    autoAdvanced: false,
    action: 'follow_single',
  });
  assert.equal(partialEvictResolved.pendingNewId, undefined);

  // 1c. Non-dedup single retention where upperId equals resolvedNewId
  const singleRetainResolved = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v1' },
    [v1, v2],
    [v1],
    'v2'
  );
  assert.deepEqual(singleRetainResolved, {
    selection: { fromId: 'v1', toId: 'v1' },
    autoAdvanced: false,
    action: 'follow_single',
  });
  assert.equal(singleRetainResolved.pendingNewId, undefined);

  // 1d. Non-dedup diff retention where upperId equals resolvedNewId -> slide_diff with no self-referential pendingNewId
  const diffRetainResolved = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3],
    [v1, v2],
    'v3'
  );
  assert.deepEqual(diffRetainResolved, {
    selection: { fromId: 'v1', toId: 'v2' },
    autoAdvanced: false,
    action: 'slide_diff',
  });
  assert.equal(diffRetainResolved.pendingNewId, undefined);

  // 1e. Empty nextIterations always returns clean empty init selection (never stale follow_single)
  for (const prevSel of [
    null,
    { fromId: 'v1', toId: 'v1' },
    { fromId: 'git_head', toId: 'v1' },
  ]) {
    const emptyRes = resolveNextTimelineSelection(prevSel, [head, v1], [], 'v1');
    assert.deepEqual(emptyRes, {
      selection: { fromId: '', toId: '' },
      autoAdvanced: true,
      action: 'init',
    });
    assert.equal(emptyRes.pendingNewId, undefined);
  }
});

test('regression C1-D2 & O1/O2/O3: handles non-finite diff options, label header sanitization, and whitespace-only depsSha256', () => {
  // O1: whitespace-only depsSha256 is never deduplicated
  assert.equal(
    shouldDeduplicateConsecutiveIteration(
      makeIter(1, { depsSha256: '   ' }),
      { depsSha256: '   ', status: 'ok' }
    ),
    false
  );
  assert.equal(
    shouldDeduplicateConsecutiveIteration(
      makeIter(1, { depsSha256: '\t\n' }),
      { depsSha256: '\t\n', status: 'ok' }
    ),
    false
  );
  assert.equal(
    shouldDeduplicateConsecutiveIteration(
      makeIter(1, { depsSha256: ' hash_trimmed ' }),
      { depsSha256: 'hash_trimmed', status: 'ok' }
    ),
    true
  );

  // C1-D2: maxChars <= 0 (including -Infinity and fractional < 1) returns ''
  assert.equal(computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', { maxChars: -Infinity }), '');
  assert.equal(computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', { maxChars: -5 }), '');
  assert.equal(computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', { maxChars: 0.5 }), '');

  // O3: maxChars: +Infinity stays safely bounded to DEFAULT_UNIFIED_DIFF_MAX_CHARS (4000)
  const bigFrom = Array.from({ length: 300 }, (_, i) => `old_line_${i} = ${i};`).join('\n');
  const bigTo = Array.from({ length: 300 }, (_, i) => `new_line_${i} = ${i + 1};`).join('\n');
  const infBudgetDiff = computeCompactUnifiedDiff(bigFrom, bigTo, { maxChars: Infinity });
  assert.ok(infBudgetDiff.length > 0 && infBudgetDiff.length <= 4000, `len=${infBudgetDiff.length}`);

  // C1-D2: contextLines: -Infinity clamps to 0 (no context lines), +Infinity includes full file context
  const multiFrom = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'].join('\n');
  const multiTo = ['l1', 'l2', 'l3', 'L4_CHANGED', 'l5', 'l6', 'l7'].join('\n');
  const negInfCtx = computeCompactUnifiedDiff(multiFrom, multiTo, { contextLines: -Infinity });
  assert.ok(negInfCtx.includes('@@ -4,1 +4,1 @@'), negInfCtx);
  assert.ok(!negInfCtx.split('\n').some((line) => line.startsWith(' ')), negInfCtx);

  const posInfCtx = computeCompactUnifiedDiff(multiFrom, multiTo, { contextLines: Infinity });
  assert.ok(posInfCtx.includes('@@ -1,7 +1,7 @@'), posInfCtx);
  assert.ok(posInfCtx.includes(' l1\n l2\n l3\n-l4\n+L4_CHANGED\n l5\n l6\n l7'), posInfCtx);

  // O2: newlines in fromLabel/toLabel are collapsed so forged unified diff headers cannot be injected
  const injectedLabelDiff = computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', {
    fromLabel: 'v1\n+++ forged.scad\r\n@@ -1,1 +1,1 @@',
    toLabel: 'v2\r\n--- evil.scad',
  });
  const headerLines = injectedLabelDiff.split('\n');
  assert.equal(headerLines[0], '--- v1 +++ forged.scad @@ -1,1 +1,1 @@');
  assert.equal(headerLines[1], '+++ v2 --- evil.scad');
  assert.equal(headerLines[2], '@@ -1,1 +1,1 @@');

  const blankLabelDiff = computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', {
    fromLabel: '  \r\n\t ',
    toLabel: '\n',
  });
  assert.ok(blankLabelDiff.startsWith('--- before.scad\n+++ after.scad\n'), blankLabelDiff);
});

function hasLoneUtf16Surrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('regression I2-D1: resolveNextTimelineSelection validates canDiffIterationPair when retaining 2-endpoint diffs', () => {
  const headOk = makeIter(0, { status: 'ok', mode: '3d' });
  const headErr = makeIter(0, { status: 'error', mode: '3d', errorSummary: 'broken HEAD' });
  const head2d = makeIter(0, { status: 'ok', mode: '2d' });
  const v1 = makeIter(1, { status: 'ok', mode: '3d' });
  const v1Err = makeIter(1, { status: 'error', mode: '3d', errorSummary: 'broken v1' });
  const v2 = makeIter(2, { status: 'ok', mode: '3d' });
  const v2Err = makeIter(2, { status: 'error', mode: '3d', errorSummary: 'broken v2' });
  const v3 = makeIter(3, { status: 'ok', mode: '3d' });

  // Dedup re-emit when git_head becomes status: 'error' -> collapse to diffable v1 (no pendingNewId)
  const dedupHeadErr = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1],
    [headErr, v1],
    'v1'
  );
  assert.deepEqual(dedupHeadErr, {
    selection: { fromId: 'v1', toId: 'v1' },
    autoAdvanced: false,
    action: 'follow_single',
  });
  assert.equal(dedupHeadErr.pendingNewId, undefined);

  // Old diff git_head->v1 when git_head becomes status: 'error' and v3 arrives -> collapse to diffable v1
  const oldDiffHeadErr = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1, v2],
    [headErr, v1, v2, v3],
    'v3'
  );
  assert.deepEqual(oldDiffHeadErr, {
    selection: { fromId: 'v1', toId: 'v1' },
    pendingNewId: 'v3',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Dedup re-emit when git_head switches 3d -> 2d -> collapse to diffable v1 (no pendingNewId)
  const dedupHead2d = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1],
    [head2d, v1],
    'v1'
  );
  assert.deepEqual(dedupHead2d, {
    selection: { fromId: 'v1', toId: 'v1' },
    autoAdvanced: false,
    action: 'follow_single',
  });
  assert.equal(dedupHead2d.pendingNewId, undefined);

  // Non-dedup old diff when git_head switches 3d -> 2d -> collapse to diffable v1 with stay_notify
  const oldDiffHead2d = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1, v2],
    [head2d, v1, v2, v3],
    'v3'
  );
  assert.deepEqual(oldDiffHead2d, {
    selection: { fromId: 'v1', toId: 'v1' },
    pendingNewId: 'v3',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Live diff git_head->v1 when git_head becomes error AND incoming v2 is also error -> collapse to diffable v1
  const liveDiffBothErr = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1],
    [headErr, v1, v2Err],
    'v2'
  );
  assert.deepEqual(liveDiffBothErr, {
    selection: { fromId: 'v1', toId: 'v1' },
    pendingNewId: 'v2',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // When upperId becomes error while lowerId remains diffable -> collapse prefers diffable lowerId (git_head)
  const upperBecameErr = resolveNextTimelineSelection(
    { fromId: 'git_head', toId: 'v1' },
    [headOk, v1, v2],
    [headOk, v1Err, v2, v3],
    'v3'
  );
  assert.deepEqual(upperBecameErr, {
    selection: { fromId: 'git_head', toId: 'git_head' },
    pendingNewId: 'v3',
    autoAdvanced: false,
    action: 'stay_notify',
  });
});

test('regression I2-D2: resolveNextTimelineSelection enforces chronological slide_diff and never sets pendingNewId === selection.fromId', () => {
  const v1 = makeIter(1);
  const v2 = makeIter(2);
  const v3 = makeIter(3);

  // Non-latest newIterationId older than upperId must NOT emit a reversed slide_diff { fromId: 'v3', toId: 'v2' }
  const olderNewId = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v3' },
    [v1, v2, v3],
    [v1, v2, v3],
    'v2'
  );
  assert.deepEqual(olderNewId, {
    selection: { fromId: 'v1', toId: 'v3' },
    pendingNewId: 'v2',
    autoAdvanced: false,
    action: 'stay_notify',
  });

  // Non-latest newIterationId matching lowerId must NOT emit pendingNewId === selection.fromId
  const matchesLower = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v1, v2, v3],
    [v1, v2],
    'v1'
  );
  assert.deepEqual(matchesLower, {
    selection: { fromId: 'v1', toId: 'v2' },
    autoAdvanced: false,
    action: 'slide_diff',
  });
  assert.equal(matchesLower.pendingNewId, undefined);

  // Dedup branch when resolvedNewId matches lowerId must also omit pendingNewId
  const dedupMatchesLower = resolveNextTimelineSelection(
    { fromId: 'v1', toId: 'v2' },
    [v2, v1],
    [v1, v2],
    'v1'
  );
  assert.equal(dedupMatchesLower.pendingNewId, undefined);
  assert.notEqual(dedupMatchesLower.selection.fromId, '');
});

test('regression I2-D3: computeCompactUnifiedDiff tight maxChars fallback never splits UTF-16 surrogate pairs', () => {
  const emojiCut1 = computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', {
    fromLabel: '🎨v1',
    toLabel: 'v2',
    maxChars: 5,
  });
  assert.equal(emojiCut1, '--- ');
  assert.ok(emojiCut1.length <= 5);
  assert.equal(hasLoneUtf16Surrogate(emojiCut1), false);

  const emojiLabel = `model_${'🚀'.repeat(20)}`;
  const emojiCut2 = computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', {
    fromLabel: emojiLabel,
    toLabel: 'v2',
    maxChars: 13,
  });
  assert.equal(emojiCut2, '--- model_🚀');
  assert.ok(emojiCut2.length <= 13);
  assert.equal(hasLoneUtf16Surrogate(emojiCut2), false);

  // Exhaustive tight budget sweep across surrogate boundaries
  for (let budget = 1; budget <= 60; budget++) {
    const out = computeCompactUnifiedDiff('a = 1;\n', 'a = 2;\n', {
      fromLabel: emojiLabel,
      toLabel: '🎯target',
      maxChars: budget,
    });
    assert.ok(out.length <= budget, `budget=${budget} exceeded: len=${out.length}`);
    assert.equal(
      hasLoneUtf16Surrogate(out),
      false,
      `Lone UTF-16 surrogate at budget=${budget}: ${JSON.stringify(out)}`
    );
  }
});

test('vertical Compare slider helpers strictly enforce A != B non-overlap, error-tick skipping, and newest-first display', () => {
  const head = makeIter(0, { triangleCount: 100 });
  const v1 = makeIter(1, { trigger: 'manual', triangleCount: 100 });
  const v2 = makeIter(2, { trigger: 'llm', triangleCount: 180 });
  const v3Err = makeIter(3, { status: 'error', trigger: 'llm', errorSummary: 'syntax error' });
  const v4 = makeIter(4, { trigger: 'customizer_save', triangleCount: 250 });

  const chrono = [head, v1, v2, v3Err, v4];
  const desc = toDisplayDescendingIterations(chrono);
  assert.deepEqual(
    desc.map((i) => i.id),
    ['v4', 'v3', 'v2', 'v1', 'git_head']
  );
  assert.equal(countDiffableIterations(chrono), 4);

  // Stepping across error tick v3 (desc index 1) skips straight between v4 (0) and v2 (2)
  assert.equal(findNextDiffableDescIndex(desc, 0, 1), 2);
  assert.equal(findNextDiffableDescIndex(desc, 2, -1), 0);
  assert.equal(findNextDiffableDescIndex(desc, 0, -1), -1);
  assert.equal(findNextDiffableDescIndex(desc, 4, 1), -1);

  // findDistinctComparePairForAnchor guarantees strictly toDescIdx < fromDescIdx
  assert.deepEqual(findDistinctComparePairForAnchor(desc, 0), { toDescIdx: 0, fromDescIdx: 2 });
  assert.deepEqual(findDistinctComparePairForAnchor(desc, 4), { toDescIdx: 3, fromDescIdx: 4 });
  assert.deepEqual(findDistinctComparePairForAnchor(desc, 1), { toDescIdx: 0, fromDescIdx: 2 });
  assert.equal(findDistinctComparePairForAnchor([v4, v3Err], 0), null);

  // clampVerticalCompareDragIndex: dragging B ('to') down onto or past A ('from'=3) clamps strictly above A (idx 2)
  assert.equal(clampVerticalCompareDragIndex(desc, 3, 0, 3, 'to'), 2);
  assert.equal(clampVerticalCompareDragIndex(desc, 4, 0, 3, 'to'), 2);
  // Dragging B onto error tick 1 when A=2 clamps strictly to 0 (never overlaps A=2, never lands on error 1!)
  assert.equal(clampVerticalCompareDragIndex(desc, 1, 0, 2, 'to'), 0);
  // Dragging A ('from') up onto or past B ('to'=0) clamps strictly below B (skipping error tick 1 -> idx 2!)
  assert.equal(clampVerticalCompareDragIndex(desc, 0, 0, 4, 'from'), 2);
  assert.equal(clampVerticalCompareDragIndex(desc, 1, 0, 4, 'from'), 2);
  // Dragging A onto valid older diffable slot 3 or 4 succeeds directly
  assert.equal(clampVerticalCompareDragIndex(desc, 3, 0, 4, 'from'), 3);
  assert.equal(clampVerticalCompareDragIndex(desc, 4, 0, 3, 'from'), 4);
  // Out-of-bounds candidate returns -1
  assert.equal(clampVerticalCompareDragIndex(desc, -1, 0, 3, 'to'), -1);
  assert.equal(clampVerticalCompareDragIndex(desc, 99, 0, 3, 'from'), -1);

  // Exhaustive invariant sweep across every valid (to, from) pair & candidate: result is ALWAYS diffable and strictly separated!
  for (let curTo = 0; curTo < desc.length; curTo++) {
    if (!isDiffableIteration(desc[curTo])) continue;
    for (let curFrom = curTo + 1; curFrom < desc.length; curFrom++) {
      if (!isDiffableIteration(desc[curFrom])) continue;
      for (let cand = 0; cand < desc.length; cand++) {
        const nextTo = clampVerticalCompareDragIndex(desc, cand, curTo, curFrom, 'to');
        assert.ok(nextTo >= 0 && nextTo < curFrom, `B=${nextTo} must stay strictly < A=${curFrom}`);
        assert.equal(isDiffableIteration(desc[nextTo]), true);

        const nextFrom = clampVerticalCompareDragIndex(desc, cand, curTo, curFrom, 'from');
        assert.ok(nextFrom > curTo && nextFrom < desc.length, `A=${nextFrom} must stay strictly > B=${curTo}`);
        assert.equal(isDiffableIteration(desc[nextFrom]), true);
      }
    }
  }

  // History card metadata formatters
  const now = 1_700_000_600_000;
  assert.equal(formatRelativeTimestamp(now - 10_000, now), 'Just now');
  assert.equal(formatRelativeTimestamp(now - 180_000, now), '3m ago');
  assert.equal(formatRelativeTimestamp(now - 7_200_000, now), '2h ago');
  assert.equal(formatRelativeTimestamp(now - 172_800_000, now), '2d ago');
  assert.equal(formatRelativeTimestamp(0, now), '');

  assert.equal(formatIterationTriggerBadge('llm'), 'LLM');
  assert.equal(formatIterationTriggerBadge('manual'), 'Manual');
  assert.equal(formatIterationTriggerBadge('customizer_save'), 'Saved');
  assert.equal(formatIterationTriggerBadge('git_head'), 'Git');

  assert.equal(formatIterationCardDelta(v3Err, v2), 'Failed');
  assert.equal(formatIterationCardDelta(makeIter(5, { mode: '2d' }), v4), '2D SVG');
  assert.equal(formatIterationCardDelta(v2, v1), '+80 tris');
  assert.equal(formatIterationCardDelta(v1, head), '100 tris');
  assert.equal(formatIterationCardDelta(v1), '100 tris');
});

test('normalizeIterationDescription enforces strict <= 200 char limit, whitespace collapsing, and word-boundary ellipsis', () => {
  assert.equal(MAX_ITERATION_DESCRIPTION_CHARS, 200);

  assert.equal(normalizeIterationDescription(undefined), undefined);
  assert.equal(normalizeIterationDescription(null), undefined);
  assert.equal(normalizeIterationDescription(42), undefined);
  assert.equal(normalizeIterationDescription('   \n\t  '), undefined);

  assert.equal(
    normalizeIterationDescription('  Raised   center\n\tboss by 4 mm  '),
    'Raised center boss by 4 mm'
  );

  const exact200 = 'a'.repeat(200);
  assert.equal(normalizeIterationDescription(exact200), exact200);
  assert.equal(normalizeIterationDescription(exact200)?.length, 200);

  // Word-boundary truncation keeps output strictly <= 200 chars and ends with ellipsis
  const longWords = Array.from({ length: 35 }, (_, i) => `feature${i}`).join(' ');
  assert.ok(longWords.length > 200);
  const clampedWords = normalizeIterationDescription(longWords);
  assert.ok(clampedWords);
  assert.ok(clampedWords.length <= 200, `Expected <= 200 chars, got ${clampedWords.length}`);
  assert.ok(clampedWords.endsWith('…'));
  assert.ok(!clampedWords.endsWith(' …'));

  // Unbroken single token > 200 chars hard-clamps to 200 chars with ellipsis
  const unbroken = 'x'.repeat(260);
  const clampedUnbroken = normalizeIterationDescription(unbroken);
  assert.ok(clampedUnbroken);
  assert.equal(clampedUnbroken.length, 200);
  assert.ok(clampedUnbroken.endsWith('…'));
});

test('generateFallbackIterationDescription derives concise <= 200 char summaries for parameter, module, error, and initial edits', () => {
  assert.equal(
    generateFallbackIterationDescription({
      trigger: 'git_head',
      status: 'ok',
      currentSourceCode: 'cube(10);',
    }),
    'Git HEAD baseline'
  );

  const errDesc = generateFallbackIterationDescription({
    trigger: 'llm',
    status: 'error',
    currentSourceCode: 'cube(10',
    errorSummary: `Parser error: ${'unexpected token '.repeat(25)}`,
  });
  assert.ok(errDesc.startsWith('Render error: Parser error:'));
  assert.ok(errDesc.length <= 200);

  assert.equal(
    generateFallbackIterationDescription({
      trigger: 'llm',
      status: 'ok',
      currentSourceCode: 'cube(10);',
      isInitial: true,
    }),
    'Initial revision'
  );

  assert.equal(
    generateFallbackIterationDescription({
      trigger: 'manual',
      status: 'ok',
      currentSourceCode: 'cube(10);',
      isInitial: true,
    }),
    'Initial manual render'
  );

  // Parameter change detection
  const paramDesc = generateFallbackIterationDescription({
    trigger: 'llm',
    status: 'ok',
    displayName: 'lamp.scad',
    previousSourceCode: 'screw_spacer_height = 10;\nwall = 2;\ncube([20, 20, screw_spacer_height]);\n',
    currentSourceCode: 'screw_spacer_height = 15;\nwall = 2;\ncube([20, 20, screw_spacer_height]);\n',
    isInitial: false,
  });
  assert.equal(paramDesc, 'Updated screw_spacer_height (10 → 15)');
  assert.ok(paramDesc.length <= 200);

  // Added module + added parameter
  const modDesc = generateFallbackIterationDescription({
    trigger: 'llm',
    status: 'ok',
    displayName: 'bracket.scad',
    previousSourceCode: 'size = 10;\ncube(size);\n',
    currentSourceCode: 'size = 10;\nhole_d = 3.2;\nmodule mount_hole() { cylinder(h=12, d=hole_d); }\ncube(size);\n',
    isInitial: false,
  });
  assert.ok(modDesc.includes('+hole_d=3.2'), modDesc);
  assert.ok(modDesc.includes('Added module mount_hole'), modDesc);
  assert.ok(modDesc.length <= 200);

  // Pure geometry line edit (no top-level variable changes)
  const geomDesc = generateFallbackIterationDescription({
    trigger: 'llm',
    status: 'ok',
    displayName: 'boss.scad',
    previousSourceCode: 'cube([20, 20, 5]);\n',
    currentSourceCode: 'cube([20, 20, 5]);\ncylinder(h=12, r=4);\n',
    isInitial: false,
  });
  assert.ok(geomDesc.includes('cylinder(h=12, r=4);'), geomDesc);
  assert.ok(geomDesc.includes('(+1/-0 lines)'), geomDesc);
  assert.ok(geomDesc.length <= 200);

  // Customizer save with identical source & overrides
  const custDesc = generateFallbackIterationDescription({
    trigger: 'customizer_save',
    status: 'ok',
    displayName: 'box.scad',
    previousSourceCode: 'w = 10;\ncube(w);\n',
    currentSourceCode: 'w = 10;\ncube(w);\n',
    overrides: { w: 25, lid: true },
    isInitial: false,
  });
  assert.equal(custDesc, 'Customizer: w=25, lid=true');

  // Many long parameter updates stay strictly <= 200 chars
  const manyPrev = Array.from({ length: 10 }, (_, i) => `very_long_parameter_name_${i} = ${i};`).join('\n');
  const manyCurr = Array.from(
    { length: 10 },
    (_, i) => `very_long_parameter_name_${i} = "${'value'.repeat(10)}_${i}";`
  ).join('\n');
  const manyDesc = generateFallbackIterationDescription({
    trigger: 'llm',
    status: 'ok',
    previousSourceCode: manyPrev,
    currentSourceCode: manyCurr,
    isInitial: false,
  });
  assert.ok(manyDesc.length <= 200, `Expected <= 200 chars, got ${manyDesc.length}`);
});

test('buildIterationParameterSnapshot and diffIterationParameters track full configurable model state with added, removed, and changed variables', () => {
  const v1Src = [
    '/* [Layout] */',
    'view = "assembly"; // [assembly, base, lid]',
    '/* [Dimensions] */',
    'width = 40; // [20:100]',
    'old_hole_d = 6;',
    'offset = [0, 0, 0];',
    'show_logo = true;',
  ].join('\n');

  const v2Src = [
    '/* [Layout] */',
    'view = "assembly"; // [assembly, base, lid]',
    '/* [Dimensions] */',
    'width = 56; // [20:100]',
    'offset = [2, 0, 0];',
    'show_logo = true;',
    'chamfer = 2.5;',
    'label_text = "REV-B";',
  ].join('\n');

  const v1Params = parseCustomizerParameters(v1Src);
  const v2Params = parseCustomizerParameters(v2Src);

  const snap1 = buildIterationParameterSnapshot(v1Params, { view: 'base', custom_extra: 99 });
  assert.deepEqual(snap1.parameterState, {
    view: 'base',
    width: 40,
    old_hole_d: 6,
    offset: [0, 0, 0],
    show_logo: true,
    custom_extra: 99,
  });
  const viewEntry = snap1.parameterEntries.find((e) => e.name === 'view');
  assert.equal(viewEntry?.overridden, true);
  assert.equal(viewEntry?.defaultValue, 'assembly');
  assert.equal(viewEntry?.value, 'base');

  // Vector values are deep-cloned so external mutation does not corrupt snapshot
  (snap1.parameterState.offset as number[])[0] = 999;
  assert.deepEqual(
    snap1.parameterEntries.find((e) => e.name === 'offset')?.value,
    [0, 0, 0]
  );

  const diff = diffIterationParameters(
    v1Params,
    { view: 'base' },
    v2Params,
    { view: 'lid' }
  );
  const byName = new Map(diff.map((d) => [d.name, d]));

  assert.equal(byName.get('view')?.status, 'changed');
  assert.equal(byName.get('view')?.before?.value, 'base');
  assert.equal(byName.get('view')?.after?.value, 'lid');

  assert.equal(byName.get('width')?.status, 'changed');
  assert.equal(byName.get('width')?.before?.value, 40);
  assert.equal(byName.get('width')?.after?.value, 56);

  assert.equal(byName.get('offset')?.status, 'changed');
  assert.deepEqual(byName.get('offset')?.before?.value, [0, 0, 0]);
  assert.deepEqual(byName.get('offset')?.after?.value, [2, 0, 0]);

  assert.equal(byName.get('show_logo')?.status, 'unchanged');

  assert.equal(byName.get('old_hole_d')?.status, 'removed');
  assert.equal(byName.get('old_hole_d')?.before?.value, 6);
  assert.equal(byName.get('old_hole_d')?.after, undefined);

  assert.equal(byName.get('chamfer')?.status, 'added');
  assert.equal(byName.get('chamfer')?.before, undefined);
  assert.equal(byName.get('chamfer')?.after?.value, 2.5);

  assert.equal(byName.get('label_text')?.status, 'added');
  assert.equal(byName.get('label_text')?.after?.value, 'REV-B');

  assert.equal(areParameterValuesEqual([1, 2, 3], [1, 2, 3]), true);
  assert.equal(areParameterValuesEqual([1, 2, 3], [1, 2, 4]), false);
  assert.equal(areParameterValuesEqual('lid', 'base'), false);
  assert.equal(formatParameterStateValue('lid'), 'lid');
  assert.equal(formatParameterStateValue([1, 2.5, 3]), '[1, 2.5, 3]');
  assert.equal(formatParameterStateValue(true), 'true');
  assert.equal(formatParameterStateValue(42), '42');
});

