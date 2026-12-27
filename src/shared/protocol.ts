// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { ThreeWayDiffStats } from './geometryDiff.ts';
import type { SpatialPin } from './spatialPins.ts';

export type RenderBackend = 'manifold' | 'cgal';
export type ProjectionMode = 'perspective' | 'orthographic';
export type ExportFormat = 'stl' | 'off' | '3mf' | 'svg' | 'png';
export type CameraPreset = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';
export type LogSeverity = 'echo' | 'warning' | 'error' | 'info';
export type DiffDisplayMode = 'overlay' | 'current' | 'head';
export type DiffChannelRole = 'unchanged' | 'added' | 'removed';
export type DiffComputationMode = 'csg3' | 'overlay';

export interface DiffLayerVisibility {
  unchanged: boolean;
  added: boolean;
  removed: boolean;
}

export type IterationStatus = 'ok' | 'error';
export type IterationTrigger = 'llm' | 'manual' | 'customizer_save' | 'git_head';

export interface WorkspaceFilePayload {
  /** POSIX path relative to the virtual /work root (e.g. "main.scad", "lib/utils.scad") */
  path: string;
  /** UTF-8 string for text files or base64 for binary assets (STL/PNG/DXF/etc.) */
  content: string;
  encoding: 'utf8' | 'base64';
}

export interface LogEntry {
  severity: LogSeverity;
  message: string;
  file?: string;
  line?: number;
  isLibrary?: boolean;
}

export interface BoundingBox {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  center: [number, number, number];
  radius: number;
}

export type CustomizerParamType = 'number' | 'boolean' | 'string' | 'enum' | 'vector';

export interface CustomizerEnumOption {
  value: string | number;
  label: string;
}

export interface CustomizerParameter {
  name: string;
  section: string;
  description: string;
  type: CustomizerParamType;
  value: number | boolean | string | number[];
  line: number;
  min?: number;
  max?: number;
  step?: number;
  options?: CustomizerEnumOption[];
}

export type ParameterValue = number | boolean | string | number[];

export interface IterationParameterEntry {
  name: string;
  section: string;
  type: CustomizerParamType;
  /** Effective value active in this iteration (override if set, otherwise source default) */
  value: ParameterValue;
  /** Default value declared in the .scad source (when declared in source) */
  defaultValue?: ParameterValue;
  /** True when the effective value was overridden via Customizer / -D */
  overridden?: boolean;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: CustomizerEnumOption[];
}

export type ParameterDiffStatus = 'unchanged' | 'changed' | 'added' | 'removed';

export interface ParameterDiffItem {
  name: string;
  section: string;
  status: ParameterDiffStatus;
  before?: IterationParameterEntry;
  after?: IterationParameterEntry;
}

export interface IterationSummary {
  /** Stable unique identifier (e.g. "git_head", "iter_0001_...") */
  id: string;
  /** 0 for optional Git HEAD baseline, 1..N monotonically increasing for recorded iterations */
  index: number;
  /** Compact timeline tick label (e.g. "HEAD", "v1", "v2", ..., "v50") */
  label: string;
  /** Epoch milliseconds when recorded */
  timestamp: number;
  /** Trigger that recorded this iteration */
  trigger: IterationTrigger;
  /** 'ok' for renderable geometry; 'error' for non-diffable failed/syntax-error renders */
  status: IterationStatus;
  /** Render dimensionality */
  mode: '3d' | '2d';
  /** Content-addressed SHA-256 of entryFile + workspace files + overrides */
  depsSha256: string;
  /** Model display title (e.g. "bracket.scad") */
  displayName: string;
  /** Triangle count for 3D iterations when status === 'ok' */
  triangleCount?: number;
  /** 3D bounding box when status === 'ok' and mode === '3d' */
  bounds?: BoundingBox;
  /** Concise first error line when status === 'error' */
  errorSummary?: string;
  /** Brief description (max 200 chars) of what changed in this revision */
  description?: string;
  /** Complete resolved map of all user-configurable model variables and their values in this version */
  parameterState?: Record<string, ParameterValue>;
  /** Count of user-configurable model variables stored for this version */
  parameterCount?: number;
  /** True when historical parameter metadata was unavailable or unrecoverable for this version */
  parameterMetadataMissing?: boolean;
  /** Count of active spatial pins that triggered this modification (stored in full inside the iteration bundle) */
  triggeringPinCount?: number;
  /** True when the rendered OFF/SVG artifact is cached on disk (false if evicted and needs re-render) */
  hasCachedMesh: boolean;
}

export interface StandaloneTimelineEntry extends IterationSummary {
  /** Embedded OFF or SVG text for offline standalone CLI HTML playback */
  dataText?: string;
  /** Embedded entry .scad source for offline inspection */
  sourceCode?: string;
  /** Full Customizer parameter definitions for this version */
  parameters?: CustomizerParameter[];
  /** Explicit Customizer / -D overrides active in this version */
  overrides?: Record<string, ParameterValue>;
  /** Optional compiler logs (especially for status === 'error' ticks) */
  logs?: LogEntry[];
}

export interface TimelineMetadata {
  /** Stable SHA-256 key identifying the model/file timeline on the server */
  modelKey: string;
  /** True when the file is Git-tracked and a far-left HEAD baseline tick is available */
  hasGitHead: boolean;
  /** True for unnamed/inline timelines where the viewer may offer a Clear button */
  isInline?: boolean;
  /** Chronological timeline summaries (optional Git HEAD at index 0, then v1..vN ascending) */
  iterations: IterationSummary[];
  /** Currently rendered or most recently recorded iteration ID */
  activeIterationId?: string;
  /** Persisted unified cross-iteration pins for this model */
  persistedPins?: SpatialPin[];
  /** True when legacy pre-1.9.0 iterations lack parameterState metadata and should be migrated in background */
  needsParameterMigration?: boolean;
  /** Number of legacy iterations awaiting background parameter metadata conversion */
  legacyMigrationCount?: number;
  /** Offline-embedded iteration payloads for standalone CLI HTML (strictly <= 10 entries) */
  standaloneEntries?: StandaloneTimelineEntry[];
}

export type DiffViewStyle = 'csg' | 'split';

export type SplitWipeRightMode = 'csg' | 'after';

export type RenderScadAction =
  | 'render'
  | 'export'
  | 'cancel'
  | 'save_snapshot'
  | 'list_iterations'
  | 'get_iteration'
  | 'diff_iterations'
  | 'clear_iterations'
  | 'restore_iteration'
  | 'save_pins'
  | 'get_iteration_diff_context'
  | 'migrate_history_metadata';

export interface ThreeWayDiffPayload {
  ok: boolean;
  isDiff: true;
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  computationMode: DiffComputationMode;
  fallbackReason?: string;
  displayName: string;
  modelKey?: string;
  projectId?: string;
  sourceCode?: string;
  /** Legacy / Git ref label (e.g. "HEAD", "Before", or "v2") for backward compatibility */
  headRef?: string;
  fromIterationId?: string;
  toIterationId?: string;
  fromLabel?: string;
  toLabel?: string;
  /** Brief revision description (max 200 chars) for the Before (A) operand */
  fromDescription?: string;
  /** Brief revision description (max 200 chars) for the After (B) operand */
  toDescription?: string;
  /** Full Customizer parameters for the Before (A) operand */
  fromParameters?: CustomizerParameter[];
  /** Active overrides for the Before (A) operand */
  fromOverrides?: Record<string, ParameterValue>;
  /** Complete resolved variable state for the Before (A) operand */
  fromParameterState?: Record<string, ParameterValue>;
  /** True when the Before (A) operand has no stored historical parameter metadata */
  fromParameterMetadataMissing?: boolean;
  /** Full Customizer parameters for the After (B) operand */
  parameters?: CustomizerParameter[];
  /** Active overrides for the After (B) operand */
  overrides?: Record<string, ParameterValue>;
  /** Complete resolved variable state for the After (B) operand */
  parameterState?: Record<string, ParameterValue>;
  /** True when the After (B) operand has no stored historical parameter metadata */
  parameterMetadataMissing?: boolean;
  bounds?: BoundingBox;
  triangleCount?: number;
  diffStats?: ThreeWayDiffStats;
  logs: LogEntry[];
  durationMs: number;
  cacheHit?: boolean;
  headCacheHit?: boolean;
  depsSha256?: string;
  headDepsSha256?: string;
  cancelled?: boolean;
  superseded?: boolean;
  timedOut?: boolean;
  error?: string;
  /** Full After / target operand (OFF or SVG) for "After" preset & 2-mesh overlay fallback */
  dataText?: string;
  /** Full Before / baseline operand (OFF or SVG) for "Before" preset & 2-mesh overlay fallback */
  headDataText?: string;
  meshDeferred?: boolean;
  deferredMeshId?: string;
  headMeshDeferred?: boolean;
  deferredHeadMeshId?: string;
  /** 3-way CSG (OFF) or 2D boolean (SVG) channels (empty string when empty boolean) */
  unchangedDataText?: string;
  addedDataText?: string;
  removedDataText?: string;
  unchangedMeshDeferred?: boolean;
  deferredUnchangedMeshId?: string;
  addedMeshDeferred?: boolean;
  deferredAddedMeshId?: string;
  removedMeshDeferred?: boolean;
  deferredRemovedMeshId?: string;
  previewHtmlPath?: string;
  timeline?: TimelineMetadata;
}
