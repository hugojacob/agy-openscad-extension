// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

export type RenderBackend = 'manifold' | 'cgal';
export type ProjectionMode = 'perspective' | 'orthographic';
export type ExportFormat = 'stl' | 'off' | '3mf' | 'svg' | 'png';
export type CameraPreset = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';
export type LogSeverity = 'echo' | 'warning' | 'error' | 'info';
export type DiffDisplayMode = 'overlay' | 'current' | 'head';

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
