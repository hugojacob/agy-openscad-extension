// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { LogEntry, WorkspaceFilePayload } from '../shared/protocol.ts';

export interface BundledFontData {
  name: string;
  bytes: Uint8Array;
}

export interface WasmWorkerInitData {
  compiledWasmModule: WebAssembly.Module;
  jsPath: string;
  wasmPath: string;
  fonts: BundledFontData[];
  fontsConfXml: string;
}

export interface WasmOutputSpec {
  /** Virtual MEMFS output path, e.g. "/out/model.off" */
  path: string;
  /** Optional OpenSCAD --export-format flag value (e.g. "off", "binstl", "3mf", "svg") */
  exportFormat?: string;
}

export interface WasmWorkerJob {
  jobId: number;
  files: WorkspaceFilePayload[];
  entryFile: string;
  args: string[];
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  libraryFiles?: WorkspaceFilePayload[];
  projectFonts?: WorkspaceFilePayload[];
  preRunEnv?: Record<string, string>;
}

export interface WasmWorkerJobResult {
  type: 'result';
  jobId: number;
  ok: boolean;
  exitCode: number;
  /** Convenience bytes for the first entry in outputs[] */
  data?: Uint8Array;
  /** All produced output files keyed by MEMFS path */
  outputs: Record<string, Uint8Array>;
  /** Raw JSON string from /out/summary.json when includeSummary is true */
  summaryJson?: string;
  logs: LogEntry[];
  rawOutput: string[];
  error?: string;
}

export interface WasmWorkerReadyMessage {
  type: 'ready';
}

export interface WasmWorkerInitErrorMessage {
  type: 'init-error';
  error: string;
}

export type WasmWorkerOutboundMessage =
  | WasmWorkerReadyMessage
  | WasmWorkerInitErrorMessage
  | WasmWorkerJobResult;

/**
 * When a single OpenSCAD invocation requests multiple geometry `-o` outputs,
 * OpenSCAD re-evaluates the AST per output pass and emits duplicate WARNING/ECHO lines.
 * Deduplicate repeated WARNING/ECHO lines in that multi-output case while preserving
 * all lines intact for single-output renders (where loops may intentionally repeat ECHO).
 */
export function deduplicateMultiPassRawOutput(
  rawLines: string[],
  geometryOutputCount: number
): string[] {
  if (geometryOutputCount <= 1) {
    return rawLines;
  }
  const seenRepeatable = new Set<string>();
  const result: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (/^(?:WARNING:|ECHO:)/i.test(trimmed)) {
      if (seenRepeatable.has(trimmed)) {
        continue;
      }
      seenRepeatable.add(trimmed);
    }
    result.push(line);
  }
  return result;
}

export const MIN_SUPPORTED_NODE_MAJOR = 22;

export interface NodeRuntimeInfo {
  /** Semver version string without leading 'v', e.g. "24.22.0" */
  nodeVersion: string;
  /** Parsed major version integer (0 if unavailable/unparseable) */
  nodeMajor: number;
  /** Electron version string when launched via Antigravity Desktop's bundled runtime (ELECTRON_RUN_AS_NODE=1) */
  electronVersion?: string;
  /** True when running inside Antigravity Desktop's bundled Electron Node runtime */
  isBundledRuntime: boolean;
  /** True when nodeMajor >= MIN_SUPPORTED_NODE_MAJOR */
  isSupported: boolean;
  /** Compact, path-free diagnostic label, e.g. "Node v24.22.0 (Antigravity bundled)" */
  label: string;
  /** Actionable warning message when running below the minimum supported Node.js major */
  warning?: string;
}

/**
 * Inspects Node.js runtime metadata (`process.versions`) at startup to distinguish
 * Antigravity Desktop's bundled Electron runtime (`ELECTRON_RUN_AS_NODE=1`) from a
 * system Node.js binary and guard against unsupported Node majors.
 */
export function detectNodeRuntimeInfo(
  versions: { readonly node?: string; readonly electron?: string } =
    typeof process !== 'undefined' && process.versions ? process.versions : {},
  minMajor = MIN_SUPPORTED_NODE_MAJOR
): NodeRuntimeInfo {
  const rawNode = typeof versions.node === 'string' ? versions.node.trim().replace(/^v/i, '') : '';
  const nodeVersion = rawNode || 'unknown';
  const majorMatch = rawNode.match(/^(\d+)/);
  const nodeMajor = majorMatch ? Number.parseInt(majorMatch[1], 10) : 0;
  const electronVersion =
    typeof versions.electron === 'string' && versions.electron.trim().length > 0
      ? versions.electron.trim()
      : undefined;
  const isBundledRuntime = Boolean(electronVersion);
  const safeMinMajor = Number.isFinite(minMajor) && minMajor > 0 ? Math.floor(minMajor) : MIN_SUPPORTED_NODE_MAJOR;
  const isSupported = nodeMajor >= safeMinMajor;
  const sourceTag = isBundledRuntime ? 'Antigravity bundled' : 'system';
  const label =
    nodeVersion === 'unknown'
      ? `Node unknown (${sourceTag})`
      : `Node v${nodeVersion} (${sourceTag})`;
  const warning = isSupported
    ? undefined
    : `OpenSCAD Preview requires Node.js >=${safeMinMajor}.0.0; detected ${label}. Upgrade Node.js or run inside Antigravity Desktop.`;

  return {
    nodeVersion,
    nodeMajor,
    ...(electronVersion ? { electronVersion } : {}),
    isBundledRuntime,
    isSupported,
    label,
    ...(warning ? { warning } : {}),
  };
}
