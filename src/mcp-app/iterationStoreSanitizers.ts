// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { normalizeIterationDescription } from '../shared/iterationHistory.ts';
import type {
  BoundingBox,
  DiffChannelRole,
  IterationStatus,
  IterationTrigger,
  LogEntry,
  RenderBackend,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import { MAX_SPATIAL_PINS, type BoundsOffsets, type SpatialPin } from '../shared/spatialPins.ts';
import {
  ITERATION_OVERRIDE_KEY_RE,
  ITERATION_PIN_ID_RE,
  ITERATION_SAFE_FILENAME_RE,
  ITERATION_STORE_FORBIDDEN_KEYS,
  isValidIterationId,
  type StoredIterationMeta,
  type StoredModelManifest,
} from './iterationStoreTypes.ts';

export function iterStoreIsFiniteVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    Number.isFinite(v[0]) &&
    typeof v[1] === 'number' &&
    Number.isFinite(v[1]) &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[2])
  );
}

export function iterStoreSanitizeBounds(raw: unknown): BoundingBox | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (
    !iterStoreIsFiniteVec3(obj.min) ||
    !iterStoreIsFiniteVec3(obj.max) ||
    !iterStoreIsFiniteVec3(obj.size) ||
    !iterStoreIsFiniteVec3(obj.center) ||
    typeof obj.radius !== 'number' ||
    !Number.isFinite(obj.radius) ||
    obj.radius < 0
  ) {
    return undefined;
  }
  return {
    min: [obj.min[0], obj.min[1], obj.min[2]],
    max: [obj.max[0], obj.max[1], obj.max[2]],
    size: [obj.size[0], obj.size[1], obj.size[2]],
    center: [obj.center[0], obj.center[1], obj.center[2]],
    radius: obj.radius,
  };
}

export function iterStoreSanitizeBoundsOffsets(raw: unknown): BoundsOffsets | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const keys = ['fromMinX', 'fromMaxX', 'fromMinY', 'fromMaxY', 'fromMinZ', 'fromMaxZ'] as const;
  for (const key of keys) {
    if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) {
      return null;
    }
  }
  return {
    fromMinX: obj.fromMinX as number,
    fromMaxX: obj.fromMaxX as number,
    fromMinY: obj.fromMinY as number,
    fromMaxY: obj.fromMaxY as number,
    fromMinZ: obj.fromMinZ as number,
    fromMaxZ: obj.fromMaxZ as number,
  };
}

export function iterStoreSanitizeOverrides(
  raw: unknown
): Record<string, number | boolean | string | number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, number | boolean | string | number[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ITERATION_OVERRIDE_KEY_RE.test(k) || ITERATION_STORE_FORBIDDEN_KEYS.has(k)) {
      continue;
    }
    if (
      (typeof v === 'number' && Number.isFinite(v)) ||
      typeof v === 'boolean' ||
      typeof v === 'string' ||
      (Array.isArray(v) && v.every((item) => typeof item === 'number' && Number.isFinite(item)))
    ) {
      clean[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  return clean;
}

export function iterStoreSanitizeLogs(raw: unknown): LogEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const sev = obj.severity;
    if (sev !== 'echo' && sev !== 'warning' && sev !== 'error' && sev !== 'info') continue;
    if (typeof obj.message !== 'string') continue;
    const entry: LogEntry = {
      severity: sev,
      message: obj.message.slice(0, 4000),
    };
    if (typeof obj.file === 'string' && obj.file.length > 0) {
      entry.file = obj.file.slice(0, 512);
    }
    if (typeof obj.line === 'number' && Number.isFinite(obj.line) && obj.line >= 0) {
      entry.line = Math.floor(obj.line);
    }
    out.push(entry);
    if (out.length >= 500) break;
  }
  return out;
}

export function iterStoreSanitizeWorkspaceFiles(raw: unknown): WorkspaceFilePayload[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceFilePayload[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path !== 'string' || typeof obj.content !== 'string') continue;
    const encoding = obj.encoding === 'base64' ? 'base64' : 'utf8';
    out.push({ path: obj.path, content: obj.content, encoding });
  }
  return out;
}

export function iterStoreSanitizeDiffRole(raw: unknown): DiffChannelRole | undefined {
  if (raw === 'unchanged' || raw === 'added' || raw === 'removed') {
    return raw;
  }
  return undefined;
}

/**
 * Validates and sanitizes persisted unified cross-iteration SpatialPin[] payloads.
 * Caps count to MAX_SPATIAL_PINS (8), enforces finite 3-tuples, validates diffRole,
 * and rejects prototype-pollution iterationIds (__proto__, constructor, prototype).
 */
export function sanitizePersistedPins(raw: unknown): SpatialPin[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: SpatialPin[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SPATIAL_PINS) {
      break;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    if (!iterStoreIsFiniteVec3(obj.point) || !iterStoreIsFiniteVec3(obj.normal)) {
      continue;
    }

    let sanitizedIterationId: string | undefined;
    if (obj.iterationId !== undefined && obj.iterationId !== null) {
      if (typeof obj.iterationId !== 'string') {
        continue;
      }
      const trimmedIterId = obj.iterationId.trim();
      if (trimmedIterId.length > 0) {
        if (
          ITERATION_STORE_FORBIDDEN_KEYS.has(trimmedIterId) ||
          !ITERATION_PIN_ID_RE.test(trimmedIterId)
        ) {
          continue;
        }
        sanitizedIterationId = trimmedIterId;
      }
    }

    const rawUid = typeof obj.uid === 'string' ? obj.uid.trim().slice(0, 64) : '';
    const uid =
      rawUid && !ITERATION_STORE_FORBIDDEN_KEYS.has(rawUid) && ITERATION_PIN_ID_RE.test(rawUid)
        ? rawUid
        : `pin_${out.length + 1}`;

    const numVal =
      typeof obj.number === 'number' && Number.isFinite(obj.number) && obj.number >= 1
        ? Math.min(MAX_SPATIAL_PINS, Math.floor(obj.number))
        : out.length + 1;

    const faceLabel =
      typeof obj.faceLabel === 'string' && obj.faceLabel.trim().length > 0
        ? obj.faceLabel.trim().slice(0, 64)
        : 'surface';

    const note = typeof obj.note === 'string' ? obj.note.slice(0, 2000) : '';
    const priorTurn = Boolean(obj.priorTurn);
    const boundsOffsets = iterStoreSanitizeBoundsOffsets(obj.boundsOffsets);

    const pin: SpatialPin = {
      uid,
      number: numVal,
      point: [obj.point[0], obj.point[1], obj.point[2]],
      normal: [obj.normal[0], obj.normal[1], obj.normal[2]],
      faceLabel,
      boundsOffsets,
      note,
      priorTurn,
    };

    if (sanitizedIterationId) {
      pin.iterationId = sanitizedIterationId;
    }
    if (
      typeof obj.iterationIndex === 'number' &&
      Number.isFinite(obj.iterationIndex) &&
      obj.iterationIndex >= 0
    ) {
      pin.iterationIndex = Math.floor(obj.iterationIndex);
    }
    if (typeof obj.iterationLabel === 'string' && obj.iterationLabel.trim().length > 0) {
      pin.iterationLabel = obj.iterationLabel.trim().slice(0, 64);
    }
    if (typeof obj.diffRangeLabel === 'string' && obj.diffRangeLabel.trim().length > 0) {
      pin.diffRangeLabel = obj.diffRangeLabel.trim().slice(0, 64);
    }
    const diffRole = iterStoreSanitizeDiffRole(obj.diffRole);
    if (diffRole) {
      pin.diffRole = diffRole;
    }
    if (typeof obj.capturedSnapshotId === 'string' && obj.capturedSnapshotId.trim().length > 0) {
      pin.capturedSnapshotId = obj.capturedSnapshotId.trim().slice(0, 128);
    }

    out.push(pin);
  }
  return out;
}

export function iterStoreNormalizeExternalRelPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  let normalized = rawPath.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    return null;
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      return null;
    }
  }
  return parts.join('/');
}

export function iterStoreEnsureEntryInFiles(
  entryFile: string,
  sourceCode: string,
  files: WorkspaceFilePayload[]
): WorkspaceFilePayload[] {
  const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? 'main.scad';
  const out: WorkspaceFilePayload[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const safeRel = iterStoreNormalizeExternalRelPath(file.path);
    if (!safeRel || seen.has(safeRel)) continue;
    seen.add(safeRel);
    out.push({
      path: safeRel,
      content: file.content,
      encoding: file.encoding === 'base64' ? 'base64' : 'utf8',
    });
  }

  if (!seen.has(safeEntry)) {
    out.unshift({
      path: safeEntry,
      content: sourceCode,
      encoding: 'utf8',
    });
  }

  return out;
}

export function iterStoreParseEnvInt(
  raw: string | undefined,
  fallback: number,
  minVal: number
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minVal, parsed);
}

export function iterStoreSanitizeTrigger(raw: unknown): Exclude<IterationTrigger, 'git_head'> {
  if (raw === 'manual' || raw === 'customizer_save') {
    return raw;
  }
  return 'llm';
}

export function iterStoreSanitizeMetaEntry(raw: unknown): StoredIterationMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !isValidIterationId(obj.id)) {
    return null;
  }
  if (typeof obj.index !== 'number' || !Number.isFinite(obj.index) || obj.index < 1) {
    return null;
  }
  if (
    typeof obj.bundleFileName !== 'string' ||
    !ITERATION_SAFE_FILENAME_RE.test(obj.bundleFileName)
  ) {
    return null;
  }
  const status: IterationStatus = obj.status === 'error' ? 'error' : 'ok';
  const mode: '3d' | '2d' = obj.mode === '2d' ? '2d' : '3d';
  const format: 'off' | 'svg' = obj.format === 'svg' || mode === '2d' ? 'svg' : 'off';
  const backend: RenderBackend = obj.backend === 'cgal' ? 'cgal' : 'manifold';
  const index = Math.floor(obj.index);
  const label =
    typeof obj.label === 'string' && obj.label.trim().length > 0 ? obj.label.trim() : `v${index}`;
  const timestamp =
    typeof obj.timestamp === 'number' && Number.isFinite(obj.timestamp) ? obj.timestamp : 0;
  const depsSha256 = typeof obj.depsSha256 === 'string' ? obj.depsSha256 : '';
  const displayName =
    typeof obj.displayName === 'string' && obj.displayName.trim().length > 0
      ? obj.displayName.trim()
      : 'model.scad';
  const entryFile =
    typeof obj.entryFile === 'string' && obj.entryFile.trim().length > 0
      ? obj.entryFile.trim()
      : 'main.scad';

  let meshFileName: string | undefined;
  if (
    typeof obj.meshFileName === 'string' &&
    ITERATION_SAFE_FILENAME_RE.test(obj.meshFileName)
  ) {
    meshFileName = obj.meshFileName;
  }

  const hasCachedMesh = Boolean(obj.hasCachedMesh && status === 'ok' && meshFileName);
  const bounds = iterStoreSanitizeBounds(obj.bounds);
  const triangleCount =
    typeof obj.triangleCount === 'number' &&
    Number.isFinite(obj.triangleCount) &&
    obj.triangleCount >= 0
      ? Math.floor(obj.triangleCount)
      : undefined;
  const errorSummary =
    typeof obj.errorSummary === 'string' && obj.errorSummary.trim().length > 0
      ? obj.errorSummary.trim().slice(0, 500)
      : undefined;
  const description = normalizeIterationDescription(obj.description);
  const rawParamState =
    obj.parameterState && typeof obj.parameterState === 'object' && !Array.isArray(obj.parameterState)
      ? iterStoreSanitizeOverrides(obj.parameterState)
      : undefined;
  const parameterCount =
    typeof obj.parameterCount === 'number' &&
    Number.isFinite(obj.parameterCount) &&
    obj.parameterCount >= 0
      ? Math.floor(obj.parameterCount)
      : rawParamState
        ? Object.keys(rawParamState).length
        : undefined;
  const parameterMetadataMissing = obj.parameterMetadataMissing === true;
  const triggeringPinCount =
    typeof obj.triggeringPinCount === 'number' &&
    Number.isFinite(obj.triggeringPinCount) &&
    obj.triggeringPinCount > 0
      ? Math.min(MAX_SPATIAL_PINS, Math.floor(obj.triggeringPinCount))
      : undefined;
  const meshBytesDisk =
    typeof obj.meshBytesDisk === 'number' && Number.isFinite(obj.meshBytesDisk)
      ? Math.max(0, Math.floor(obj.meshBytesDisk))
      : 0;
  const bundleBytesDisk =
    typeof obj.bundleBytesDisk === 'number' && Number.isFinite(obj.bundleBytesDisk)
      ? Math.max(0, Math.floor(obj.bundleBytesDisk))
      : 0;

  return {
    id: obj.id,
    index,
    label,
    timestamp,
    trigger: iterStoreSanitizeTrigger(obj.trigger),
    status,
    mode,
    format,
    backend,
    depsSha256,
    displayName,
    entryFile,
    ...(triangleCount !== undefined ? { triangleCount } : {}),
    ...(bounds ? { bounds } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    ...(description ? { description } : {}),
    ...(rawParamState ? { parameterState: rawParamState } : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
    ...(triggeringPinCount !== undefined ? { triggeringPinCount } : {}),
    hasCachedMesh,
    ...(hasCachedMesh && meshFileName ? { meshFileName } : {}),
    meshBytesDisk: hasCachedMesh ? meshBytesDisk : 0,
    bundleFileName: obj.bundleFileName,
    bundleBytesDisk,
  };
}

export function iterStoreParseManifestRecord(
  modelKey: string,
  parsed: unknown,
  options?: { allowMismatchedModelKey?: boolean }
): StoredModelManifest | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== 1) {
    return null;
  }
  if (!options?.allowMismatchedModelKey && rec.modelKey !== modelKey) {
    return null;
  }
  const effectiveModelKey =
    typeof rec.modelKey === 'string' && /^[0-9a-f]{64}$/.test(rec.modelKey)
      ? rec.modelKey
      : modelKey;
  const rawIters = Array.isArray(rec.iterations) ? rec.iterations : [];
  const byId = new Map<string, StoredIterationMeta>();
  for (const item of rawIters) {
    const sanitized = iterStoreSanitizeMetaEntry(item);
    if (sanitized) {
      byId.set(sanitized.id, sanitized);
    }
  }
  const iterations = [...byId.values()].sort(
    (a, b) => a.index - b.index || a.timestamp - b.timestamp || a.id.localeCompare(b.id)
  );
  let maxIdx = 0;
  for (const it of iterations) {
    if (it.index > maxIdx) {
      maxIdx = it.index;
    }
  }
  const rawNextIndex =
    typeof rec.nextIndex === 'number' && Number.isFinite(rec.nextIndex)
      ? Math.floor(rec.nextIndex)
      : 1;
  const nextIndex = Math.max(1, rawNextIndex, maxIdx + 1);
  const filePath =
    typeof rec.filePath === 'string' && rec.filePath.trim().length > 0
      ? rec.filePath.trim()
      : undefined;
  const canonicalId =
    typeof rec.canonicalId === 'string' && rec.canonicalId.length > 0
      ? rec.canonicalId
      : filePath
        ? `file:${filePath}`
        : `inline:${effectiveModelKey}`;
  const displayName =
    typeof rec.displayName === 'string' && rec.displayName.trim().length > 0
      ? rec.displayName.trim()
      : 'model.scad';
  const workspaceRelPath =
    typeof rec.workspaceRelPath === 'string'
      ? (iterStoreNormalizeExternalRelPath(rec.workspaceRelPath) ?? undefined)
      : undefined;
  let migratedFromModelKeys: string[] | undefined;
  if (Array.isArray(rec.migratedFromModelKeys)) {
    const seenKeys = new Set<string>();
    const cleanKeys: string[] = [];
    for (const rawKey of rec.migratedFromModelKeys) {
      if (
        typeof rawKey === 'string' &&
        /^[0-9a-f]{64}$/.test(rawKey) &&
        rawKey !== effectiveModelKey &&
        !seenKeys.has(rawKey)
      ) {
        seenKeys.add(rawKey);
        cleanKeys.push(rawKey);
        if (cleanKeys.length >= 16) break;
      }
    }
    if (cleanKeys.length > 0) {
      migratedFromModelKeys = cleanKeys;
    }
  }
  const isInline = typeof rec.isInline === 'boolean' ? rec.isInline : !filePath;
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;

  return {
    schemaVersion: 1,
    modelKey: effectiveModelKey,
    canonicalId,
    displayName,
    ...(filePath ? { filePath } : {}),
    ...(workspaceRelPath ? { workspaceRelPath } : {}),
    ...(migratedFromModelKeys ? { migratedFromModelKeys } : {}),
    isInline,
    nextIndex,
    updatedAt,
    iterations,
  };
}

export function iterStorePinContentSignature(pin: SpatialPin): string {
  return JSON.stringify([
    pin.uid,
    pin.note,
    pin.point,
    pin.normal,
    pin.faceLabel,
    pin.iterationId ?? '',
    pin.diffRole ?? '',
  ]);
}

export function iterStoreExtractSignificantLines(normalizedSource: string | null): Set<string> {
  if (!normalizedSource) return new Set();
  return new Set(
    normalizedSource
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 2)
  );
}

export function iterStoreScoreSourceMatch(
  normalizedSource: string,
  targetLines: ReadonlySet<string>,
  candidateRaw: string,
  isLatest: boolean
): { bonus: number; matched: boolean } {
  const cand = candidateRaw.replace(/\r\n/g, '\n');
  if (cand === normalizedSource) {
    return { bonus: isLatest ? 100 : 60, matched: true };
  }
  if (cand.replace(/\s+/g, ' ').trim() === normalizedSource.replace(/\s+/g, ' ').trim()) {
    return { bonus: isLatest ? 85 : 55, matched: true };
  }
  if (targetLines.size >= 3) {
    const candLines = new Set(
      cand
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 2)
    );
    if (candLines.size >= 3) {
      let inter = 0;
      for (const l of targetLines) {
        if (candLines.has(l)) inter++;
      }
      const union = targetLines.size + candLines.size - inter;
      if (union > 0 && inter / union >= 0.45) {
        return { bonus: isLatest ? 45 : 35, matched: true };
      }
    }
  }
  return { bonus: 0, matched: false };
}

/**
 * Shared `clearedAt` tombstone check: returns true only when a migration marker records
 * a clear for the target workspace (or globally when no workspace is specified) AND the
 * source manifest has not been updated after `clearedAt`.
 */
export function iterStoreIsMarkerClearedFor(
  marker: { clearedAt?: number; migratedToWorkspaceRoot?: string } | null | undefined,
  sourceUpdatedAt: number,
  targetWorkspaceRoot?: string
): boolean {
  if (!marker || marker.clearedAt === undefined) {
    return false;
  }
  if (
    targetWorkspaceRoot &&
    marker.migratedToWorkspaceRoot &&
    marker.migratedToWorkspaceRoot !== targetWorkspaceRoot
  ) {
    return false;
  }
  return sourceUpdatedAt <= marker.clearedAt;
}
