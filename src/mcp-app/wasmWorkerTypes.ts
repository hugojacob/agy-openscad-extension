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
