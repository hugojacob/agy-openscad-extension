// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type {
  BoundingBox,
  CustomizerParameter,
  IterationStatus,
  IterationSummary,
  IterationTrigger,
  LogEntry,
  ParameterValue,
  RenderBackend,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { SpatialPin } from '../shared/spatialPins.ts';

export const MAX_ITERATIONS_PER_MODEL = 50;
export const MAX_ITERATION_STORE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const VALID_MODEL_KEY_RE = /^[0-9a-f]{64}$/;
export const VALID_ITERATION_ID_RE = /^iter_\d{4,}_[0-9a-f]{8}$/;

export const ITERATION_SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
export const ITERATION_STORE_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const ITERATION_OVERRIDE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ITERATION_PIN_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const ITERATION_STALE_TMP_MS = 60_000;
export const ITERATION_MIN_TOTAL_BYTES = 4096;

export interface ResolvedModelIdentity {
  modelKey: string;
  canonicalId: string;
  displayName: string;
  isInline: boolean;
  isUnnamedInline: boolean;
  filePath?: string;
}

export interface StoredModelInfo {
  modelKey: string;
  canonicalId: string;
  displayName: string;
  filePath?: string;
  isInline: boolean;
  nextIndex: number;
}

export interface IterationStoreOptions {
  rootDir?: string;
  maxIterationsPerModel?: number;
  maxTotalBytes?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * When false (default for Git-backed `.openscad_history/`), stores iteration bundles as plain
   * UTF-8 `.bundle.json` so Git compresses and delta-packs them directly without double-gzipping.
   * Defaults to true for standalone `${PLUGIN_DATA}/iterations` stores.
   */
  compressBundles?: boolean;
  /**
   * Subdirectory under `<modelKey>/` where derived rendered mesh caches (`*.off.gz` / `*.svg.gz`)
   * are written. Use `'cache'` for Git-backed `.openscad_history/` so derived meshes stay untracked.
   */
  meshSubdir?: 'items' | 'cache';
  /**
   * When true (default for Git-backed `.openscad_history/`), stores `.scad` and dependency files
   * outside `.bundle.json` (in `<modelKey>/source/` for clean native Git diffs and in
   * `<modelKey>/items/<iterId>/` for instant local per-iteration lookup/diffing) so `.bundle.json`
   * contains pure metadata without JSON-escaped source code.
   */
  externalizeFiles?: boolean;
}

export interface ExternalIterationFileRef {
  path: string;
  encoding: 'utf8' | 'base64';
  external: true;
}

export interface RecordIterationInput {
  filePath?: string;
  displayName?: string;
  trigger: Exclude<IterationTrigger, 'git_head'>;
  status: IterationStatus;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  backend: RenderBackend;
  depsSha256: string;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
  overrides?: Record<string, number | boolean | string | number[]>;
  parameters?: CustomizerParameter[];
  logs?: LogEntry[];
  triangleCount?: number;
  bounds?: BoundingBox;
  errorSummary?: string;
  description?: string;
  triggeringPins?: SpatialPin[];
  dataText?: string;
  timestamp?: number;
}

export interface RecordIterationResult {
  modelKey: string;
  isInline: boolean;
  iteration: IterationSummary;
  deduplicated: boolean;
  iterations: IterationSummary[];
  evictedMeshes: number;
  evictedIterations: number;
}

export interface LoadedIterationRecord {
  summary: IterationSummary;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
  overrides: Record<string, ParameterValue>;
  backend: RenderBackend;
  format: 'off' | 'svg';
  parameters: CustomizerParameter[];
  parameterState: Record<string, ParameterValue>;
  parameterMetadataMissing?: boolean;
  triggeringPins?: SpatialPin[];
  missingExternalFiles?: ExternalIterationFileRef[];
  logs: LogEntry[];
  dataText?: string;
  needsRerender: boolean;
}

export interface LegacyParameterMigrationResult {
  migratedCount: number;
  missingCount: number;
  totalCount: number;
  iterations: IterationSummary[];
}

export interface IterationDiffContextItem {
  iterationId: string;
  iterationLabel: string;
  targetIterationId: string;
  targetLabel: string;
  unifiedDiff: string;
}

export interface StoredIterationMeta {
  id: string;
  index: number;
  label: string;
  timestamp: number;
  trigger: Exclude<IterationTrigger, 'git_head'>;
  status: IterationStatus;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  backend: RenderBackend;
  depsSha256: string;
  displayName: string;
  entryFile: string;
  triangleCount?: number;
  bounds?: BoundingBox;
  errorSummary?: string;
  description?: string;
  parameterState?: Record<string, ParameterValue>;
  parameterCount?: number;
  parameterMetadataMissing?: boolean;
  triggeringPinCount?: number;
  hasCachedMesh: boolean;
  meshFileName?: string;
  meshBytesDisk?: number;
  bundleFileName: string;
  bundleBytesDisk: number;
}

export interface StoredModelManifest {
  schemaVersion: 1;
  modelKey: string;
  canonicalId: string;
  displayName: string;
  filePath?: string;
  /** Workspace-relative entry path (POSIX `/`-separated) for relocation/clone resilience */
  workspaceRelPath?: string;
  /** Historical 64-hex modelKeys migrated/adopted into this model directory */
  migratedFromModelKeys?: string[];
  isInline: boolean;
  nextIndex: number;
  updatedAt: number;
  iterations: StoredIterationMeta[];
}

export interface StoredModelMigrationMarker {
  schemaVersion: 1;
  modelKey: string;
  migratedToWorkspaceRoot?: string;
  migratedToModelKey?: string;
  migratedAt: number;
  clearedAt?: number;
}

export interface MigratedIterationSnapshot {
  id: string;
  label: string;
  status: IterationStatus;
  entryFile: string;
  files: WorkspaceFilePayload[];
  bundleFileName: string;
}

export interface HistoryStoreConversionResult {
  changed: boolean;
  upgradedBundles: number;
  movedMeshes: number;
  mergedIterations: number;
  migratedParamCount: number;
  missingParamCount: number;
  rekeyedFromModelKey?: string;
  snapshotsForGit: MigratedIterationSnapshot[];
}

export interface StoredIterationBundle {
  schemaVersion: 1 | 2;
  id: string;
  entryFile: string;
  sourceCode?: string;
  externalFilesDir?: string;
  files: Array<WorkspaceFilePayload | ExternalIterationFileRef>;
  overrides: Record<string, ParameterValue>;
  backend: RenderBackend;
  parameters?: CustomizerParameter[];
  parameterState?: Record<string, ParameterValue>;
  triggeringPins?: SpatialPin[];
  logs: LogEntry[];
  errorSummary?: string;
  description?: string;
}

export interface StoredPinsFile {
  schemaVersion: 1;
  modelKey: string;
  updatedAt: number;
  pins: SpatialPin[];
}

export interface IterationStoreConfig {
  realRoot: string;
  maxIterationsPerModel: number;
  maxTotalBytes: number;
  compressBundles: boolean;
  meshSubdir: 'items' | 'cache';
  externalizeFiles: boolean;
  allocateTimestamp: (explicitTimestamp?: number) => number;
}

export interface ReadPinsOutcome {
  ok: boolean;
  pins: SpatialPin[];
}

export function isValidModelKey(modelKey: string): boolean {
  return typeof modelKey === 'string' && VALID_MODEL_KEY_RE.test(modelKey);
}

export function isValidIterationId(iterationId: string): boolean {
  return typeof iterationId === 'string' && VALID_ITERATION_ID_RE.test(iterationId);
}
