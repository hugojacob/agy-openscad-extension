// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Artifact Paths & Preconditions
// ---------------------------------------------------------------------------

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
export const PLUGIN_DIR = join(REPO_ROOT, 'antigravity-plugin');
export const MCP_SERVER_PATH = join(PLUGIN_DIR, 'scripts', 'mcp-server.mjs');
export const WASM_WORKER_PATH = join(PLUGIN_DIR, 'scripts', 'wasm-worker.mjs');
export const VIEWER_HTML_PATH = join(PLUGIN_DIR, 'scripts', 'viewer.html');
export const LAUNCHER_SH_PATH = join(PLUGIN_DIR, 'scripts', 'run-mcp-server.sh');
export const SKILL_MD_PATH = join(PLUGIN_DIR, 'skills', 'openscad-preview', 'SKILL.md');
export const WASM_JS_PATH = join(PLUGIN_DIR, 'wasm', 'openscad.js');
export const WASM_BIN_PATH = join(PLUGIN_DIR, 'wasm', 'openscad.wasm');

export const MAX_INLINE_MESH_BYTES = 750 * 1024;
export const TRAJECTORY_LIMIT_BYTES = 1024 * 1024;
export const VIEWER_HTML_MAX_BYTES = 10 * 1024 * 1024;
export const STANDALONE_MAX_ITERATIONS = 10;
export const MAX_ITERATIONS_PER_MODEL = 50;

export const REQUIRED_THEME_TOKENS: readonly string[] = [
  '--vscode-editor-background',
  '--vscode-editor-foreground',
  '--vscode-sideBar-background',
  '--vscode-editorGroupHeader-tabsBackground',
  '--vscode-panel-border',
  '--vscode-button-secondaryBackground',
  '--vscode-button-secondaryForeground',
  '--vscode-button-secondaryHoverBackground',
  '--vscode-editorWidget-background',
  '--vscode-input-background',
  '--vscode-input-foreground',
  '--vscode-input-border',
  '--vscode-panel-background',
];

export const EXPECTED_CONSOLIDATED_ACTIONS: readonly string[] = [
  'render',
  'export',
  'cancel',
  'save_snapshot',
  'list_iterations',
  'get_iteration',
  'diff_iterations',
  'clear_iterations',
  'restore_iteration',
  'save_pins',
  'get_iteration_diff_context',
  'migrate_history_metadata',
];

export function hasLiveWasmAndBuild(): boolean {
  return (
    existsSync(MCP_SERVER_PATH) &&
    existsSync(WASM_WORKER_PATH) &&
    existsSync(VIEWER_HTML_PATH) &&
    existsSync(LAUNCHER_SH_PATH) &&
    existsSync(WASM_JS_PATH) &&
    existsSync(WASM_BIN_PATH)
  );
}

export function assertBuiltPluginPresent(): void {
  const requiredPaths = [
    MCP_SERVER_PATH,
    WASM_WORKER_PATH,
    VIEWER_HTML_PATH,
    LAUNCHER_SH_PATH,
    WASM_JS_PATH,
    WASM_BIN_PATH,
  ];
  const missing = requiredPaths.filter((p) => !existsSync(p));
  assert.equal(
    missing.length,
    0,
    `Missing built plugin / WASM artifacts (run npm run fetch-wasm && npm run build:plugin): ${missing.join(', ')}`,
  );
}

// ---------------------------------------------------------------------------
// Opaque-Box Wire Types (Independently Declared — ZERO src/* Imports)
// ---------------------------------------------------------------------------

export type HostMode = 'ui' | 'cli';
export type DiffChannelRole = 'unchanged' | 'added' | 'removed';
export type DiffComputationMode = 'csg3' | 'overlay';
export type IterationStatus = 'ok' | 'error';
export type IterationTrigger = 'llm' | 'manual' | 'customizer_save' | 'git_head';

export interface BoundingBoxSummary {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

export interface IterationSummaryPayload {
  id: string;
  index: number;
  label: string;
  timestamp: number;
  trigger: IterationTrigger;
  status: IterationStatus;
  mode: '3d' | '2d';
  depsSha256: string;
  displayName: string;
  triangleCount?: number;
  bounds?: BoundingBoxSummary;
  errorSummary?: string;
  hasCachedMesh: boolean;
}

export interface SpatialPinPayload {
  uid: string;
  number: number;
  point: [number, number, number];
  normal: [number, number, number];
  faceLabel: string;
  boundsOffsets: {
    fromMinX: number;
    fromMaxX: number;
    fromMinY: number;
    fromMaxY: number;
    fromMinZ: number;
    fromMaxZ: number;
  } | null;
  note: string;
  priorTurn: boolean;
  iterationId?: string;
  iterationIndex?: number;
  iterationLabel?: string;
  diffRangeLabel?: string;
  diffRole?: DiffChannelRole;
}

export interface ThreeWayDiffStatsPayload {
  currentTriangles?: number;
  headTriangles?: number;
  deltaTriangles?: number;
  currentSize?: [number, number, number];
  headSize?: [number, number, number];
  deltaSize?: [number, number, number];
  combinedBounds?: BoundingBoxSummary;
  computationMode?: DiffComputationMode;
  fallbackReason?: string;
  unchangedTriangles?: number;
  addedTriangles?: number;
  removedTriangles?: number;
  unchangedVolumeMm3?: number;
  addedVolumeMm3?: number;
  removedVolumeMm3?: number;
  netVolumeDeltaMm3?: number;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolCallResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rpcId: number;
  isError: boolean;
  text: string;
  content: Array<{ type: string; text?: string }>;
  structuredContent: T;
  durationMs: number;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface McpSessionOptions {
  hostMode?: HostMode;
  autoInitialize?: boolean;
  pluginData?: string | null;
  extraEnv?: NodeJS.ProcessEnv;
  useLauncher?: boolean;
  defaultTimeoutMs?: number;
}

export interface ResolvedChannelPayload {
  text: string | null;
  deferredId?: string;
  wasDeferred: boolean;
}

export interface OffInspection {
  header: string;
  vertexCount: number;
  faceCount: number;
  triangleCount: number;
  bounds: BoundingBoxSummary | null;
  hasFaceColors: boolean;
  volumeMm3: number;
}

export interface SvgInspection {
  validSvg: boolean;
  viewBox: string | null;
  width: string | null;
  height: string | null;
  shapeCount: number;
  hasGeometry: boolean;
}

export interface ViewerHtmlInspection {
  html: string;
  markupHtml: string;
  byteLength: number;
  styleBlock: string;
  timelineCss: string;
  timelineTickCss: string;
  timelineMarkup: string;
  scriptBlock: string;
  strippedScriptBlock: string;
  hasElementId(id: string): boolean;
  getElementIndex(id: string): number;
  hasToken(token: string): boolean;
  hasLicenseHeader: boolean;
  hasInnerCspMeta: boolean;
}

export interface ParsedStandalonePreviewHtml<T = Record<string, unknown>> {
  html: string;
  byteLength: number;
  rawJson: string;
  payload: T;
  hasUnescapedClosingScriptInPreload: boolean;
}

interface PendingWaiter {
  method: string;
  resolve: (resp: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// E2eMcpSession — Interactive Stdio NDJSON JSON-RPC 2.0 Client
// ---------------------------------------------------------------------------

export class E2eMcpSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly defaultTimeoutMs: number;
  private nextId: number;
  private readonly pending: Map<number, PendingWaiter>;
  private readonly buffered: Map<number, JsonRpcResponse>;
  private stdoutBuffer: string;
  private readonly stderrChunks: string[];
  private stderrBytes: number;
  private readonly protocolErrors: string[];
  private exited: boolean;
  private exitCode: number | null;
  private exitSignal: NodeJS.Signals | null;
  private closed: boolean;
  private readonly exitPromise: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    child: ChildProcessWithoutNullStreams,
    defaultTimeoutMs: number,
  ) {
    this.child = child;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.nextId = 1;
    this.pending = new Map<number, PendingWaiter>();
    this.buffered = new Map<number, JsonRpcResponse>();
    this.stdoutBuffer = '';
    this.stderrChunks = [];
    this.stderrBytes = 0;
    this.protocolErrors = [];
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this.closed = false;

    this.exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      this.child.on('exit', (code, signal) => {
        this.exited = true;
        this.exitCode = code;
        this.exitSignal = signal;
        this.rejectAllPending(
          new Error(
            `MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)}). stderr:\n${this.getStderr()}`,
          ),
        );
        resolveExit({ exitCode: code, signal });
      });

      this.child.on('error', (err) => {
        this.exited = true;
        this.rejectAllPending(
          new Error(`MCP server process error: ${err.message}. stderr:\n${this.getStderr()}`),
        );
        resolveExit({ exitCode: this.exitCode, signal: this.exitSignal });
      });
    });

    this.child.stdin.on('error', () => {
      // Child exit/error handlers reject all pending waiters; suppress unhandled EPIPE.
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');

    this.child.stderr.on('data', (chunk: string) => {
      this.stderrChunks.push(chunk);
      this.stderrBytes += Buffer.byteLength(chunk, 'utf8');
      while (this.stderrBytes > 256 * 1024 && this.stderrChunks.length > 1) {
        const removed = this.stderrChunks.shift();
        if (removed !== undefined) {
          this.stderrBytes -= Buffer.byteLength(removed, 'utf8');
        }
      }
    });

    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIndex = this.stdoutBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const rawLine = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        if (rawLine.trim().length > 0) {
          this.handleStdoutLine(rawLine);
        }
        newlineIndex = this.stdoutBuffer.indexOf('\n');
      }
    });
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const msg = `Protocol violation: non-JSON line on stdout: ${line.slice(0, 300)}`;
      this.protocolErrors.push(msg);
      this.rejectAllPending(new Error(`${msg}\nstderr:\n${this.getStderr()}`));
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      const msg = `Protocol violation: JSON stdout message is not an object: ${line.slice(0, 200)}`;
      this.protocolErrors.push(msg);
      this.rejectAllPending(new Error(msg));
      return;
    }

    const resp = parsed as JsonRpcResponse;
    if (typeof resp.id === 'number') {
      const waiter = this.pending.get(resp.id);
      if (waiter) {
        this.pending.delete(resp.id);
        clearTimeout(waiter.timer);
        waiter.resolve(resp);
      } else {
        this.buffered.set(resp.id, resp);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(err);
    }
  }

  sendRaw(msg: Record<string, unknown>): void {
    if (this.exited || this.closed) {
      throw new Error(`Cannot write to closed/exited MCP session (exitCode=${String(this.exitCode)})`);
    }
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.sendRaw(payload);
  }

  sendRequestAsync(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): { id: number; promise: Promise<JsonRpcResponse> } {
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      payload.params = params;
    }

    const promise = new Promise<JsonRpcResponse>((resolveResp, rejectResp) => {
      if (this.exited) {
        rejectResp(
          new Error(`MCP server already exited before request ${method} (code=${String(this.exitCode)})`),
        );
        return;
      }
      const existing = this.buffered.get(id);
      if (existing) {
        this.buffered.delete(id);
        resolveResp(existing);
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectResp(
          new Error(
            `Timeout after ${effectiveTimeout} ms waiting for JSON-RPC response id=${id} (${method}). stderr:\n${this.getStderr()}`,
          ),
        );
      }, effectiveTimeout);
      this.pending.set(id, { method, resolve: resolveResp, reject: rejectResp, timer });
      try {
        this.sendRaw(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectResp(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return { id, promise };
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<JsonRpcResponse> {
    const { promise } = this.sendRequestAsync(method, params, timeoutMs);
    return promise;
  }

  async initialize(
    mode: HostMode = 'ui',
    protocolVersion = '2025-03-26',
  ): Promise<Record<string, unknown>> {
    const capabilities =
      mode === 'ui'
        ? { extensions: { 'io.modelcontextprotocol/ui': {} } }
        : {};
    const resp = await this.request('initialize', {
      protocolVersion,
      capabilities,
      clientInfo: { name: 'openscad-e2e-harness', version: '1.0.0' },
    });
    assert.equal(resp.error, undefined, `initialize failed: ${JSON.stringify(resp.error)}`);
    assert.ok(resp.result && typeof resp.result === 'object', 'initialize result must be an object');
    this.notify('notifications/initialized', {});
    return resp.result as Record<string, unknown>;
  }

  async ping(timeoutMs = 3_000): Promise<number> {
    const start = performance.now();
    const resp = await this.request('ping', {}, timeoutMs);
    const elapsed = performance.now() - start;
    assert.equal(resp.error, undefined, `ping failed: ${JSON.stringify(resp.error)}`);
    return elapsed;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const resp = await this.request('tools/list', {});
    assert.equal(resp.error, undefined, `tools/list failed: ${JSON.stringify(resp.error)}`);
    const tools = (resp.result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) {
      assert.fail('tools/list result.tools must be an array');
    }
    return tools as McpToolDefinition[];
  }

  async listResources(): Promise<Array<Record<string, unknown>>> {
    const resp = await this.request('resources/list', {});
    assert.equal(resp.error, undefined, `resources/list failed: ${JSON.stringify(resp.error)}`);
    const resources = (resp.result as { resources?: unknown } | undefined)?.resources;
    if (!Array.isArray(resources)) {
      assert.fail('resources/list result.resources must be an array');
    }
    return resources as Array<Record<string, unknown>>;
  }

  async readResource(
    uri: string,
  ): Promise<Array<{ uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> }>> {
    const resp = await this.request('resources/read', { uri });
    assert.equal(resp.error, undefined, `resources/read(${uri}) failed: ${JSON.stringify(resp.error)}`);
    const contents = (resp.result as { contents?: unknown } | undefined)?.contents;
    if (!Array.isArray(contents)) {
      assert.fail(`resources/read(${uri}) contents must be an array`);
    }
    return contents as Array<{
      uri: string;
      mimeType?: string;
      text?: string;
      _meta?: Record<string, unknown>;
    }>;
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<{ rpcId: number; response: JsonRpcResponse; durationMs: number }> {
    const start = performance.now();
    const { id, promise } = this.sendRequestAsync('tools/call', { name, arguments: args }, timeoutMs);
    const response = await promise;
    return { rpcId: id, response, durationMs: performance.now() - start };
  }

  private parseToolResponse<T extends Record<string, unknown>>(
    name: string,
    rpcId: number,
    response: JsonRpcResponse,
    durationMs: number,
  ): McpToolCallResult<T> {
    if (response.error) {
      throw new Error(
        `JSON-RPC error calling tool ${name}: code=${response.error.code} message=${response.error.message}`,
      );
    }
    const raw = (response.result ?? {}) as Record<string, unknown>;
    const content = Array.isArray(raw.content)
      ? (raw.content as Array<{ type: string; text?: string }>)
      : [];
    const text = content
      .filter((c) => typeof c.text === 'string')
      .map((c) => c.text ?? '')
      .join('\n');
    const structuredContent = (
      raw.structuredContent && typeof raw.structuredContent === 'object'
        ? raw.structuredContent
        : {}
    ) as T;
    return {
      rpcId,
      isError: Boolean(raw.isError),
      text,
      content,
      structuredContent,
      durationMs,
    };
  }

  callToolAsync<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): { rpcId: number; promise: Promise<McpToolCallResult<T>> } {
    const start = performance.now();
    const { id, promise } = this.sendRequestAsync('tools/call', { name, arguments: args }, timeoutMs);
    return {
      rpcId: id,
      promise: promise.then((resp) =>
        this.parseToolResponse<T>(name, id, resp, performance.now() - start),
      ),
    };
  }

  async callTool<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<McpToolCallResult<T>> {
    const { promise } = this.callToolAsync<T>(name, args, timeoutMs);
    return promise;
  }

  cancelRpc(rpcId: number | string, reason = 'Cancelled by E2E test'): void {
    this.notify('notifications/cancelled', { requestId: rpcId, reason });
  }

  async previewOpenScad<T extends Record<string, unknown> = Record<string, unknown>>(
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<McpToolCallResult<T>> {
    return this.callTool<T>('preview_openscad', args, timeoutMs);
  }

  async diffOpenScad<T extends Record<string, unknown> = Record<string, unknown>>(
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<McpToolCallResult<T>> {
    return this.callTool<T>('diff_openscad', args, timeoutMs);
  }

  async renderScad<T extends Record<string, unknown> = Record<string, unknown>>(
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<McpToolCallResult<T>> {
    return this.callTool<T>('render_scad', args, timeoutMs);
  }

  async viewScadFile<T extends Record<string, unknown> = Record<string, unknown>>(
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<McpToolCallResult<T>> {
    return this.callTool<T>('view_scad_file', args, timeoutMs);
  }

  async resolveDeferredMesh(
    deferredMeshId: string,
  ): Promise<{ mode: string; format: string; dataText: string }> {
    const res = await this.renderScad({ deferredMeshId });
    assert.equal(
      res.isError,
      false,
      `resolveDeferredMesh(${deferredMeshId}) failed: ${res.text}`,
    );
    const sc = res.structuredContent;
    assert.equal(sc.ok, true, `resolveDeferredMesh(${deferredMeshId}) structuredContent.ok !== true`);
    assert.equal(
      typeof sc.dataText,
      'string',
      `resolveDeferredMesh(${deferredMeshId}) missing dataText`,
    );
    return {
      mode: String(sc.mode ?? '3d'),
      format: String(sc.format ?? 'off'),
      dataText: sc.dataText as string,
    };
  }

  async resolveTextPayload(
    payload: Record<string, unknown>,
    textKey = 'dataText',
    deferredIdKey = 'deferredMeshId',
  ): Promise<string> {
    const inline = payload[textKey];
    if (typeof inline === 'string' && inline.length > 0) {
      return inline;
    }
    const deferredId = payload[deferredIdKey];
    if (typeof deferredId === 'string' && deferredId.length > 0) {
      const resolved = await this.resolveDeferredMesh(deferredId);
      return resolved.dataText;
    }
    throw new Error(
      `Payload missing both inline '${textKey}' and deferred '${deferredIdKey}': keys=${Object.keys(payload).join(',')}`,
    );
  }

  async resolveDiffChannelPayload(
    payload: Record<string, unknown>,
    role: DiffChannelRole,
  ): Promise<ResolvedChannelPayload> {
    const cap = role.charAt(0).toUpperCase() + role.slice(1);

    // 1. Check flat non-empty inline keys
    const flatTextKeys = [
      `${role}DataText`,
      `${role}Svg`,
      `${role}SvgText`,
      `${role}Off`,
      `${role}Text`,
    ];
    for (const key of flatTextKeys) {
      const val = payload[key];
      if (typeof val === 'string' && val.length > 0) {
        return { text: val, wasDeferred: false };
      }
    }

    // 2. Check flat deferred mesh ID keys
    const flatDeferredKeys = [
      `deferred${cap}MeshId`,
      `${role}DeferredMeshId`,
      `deferred${cap}Id`,
    ];
    for (const key of flatDeferredKeys) {
      const val = payload[key];
      if (typeof val === 'string' && val.length > 0) {
        const resolved = await this.resolveDeferredMesh(val);
        return { text: resolved.dataText, deferredId: val, wasDeferred: true };
      }
    }

    // 3. Check nested containers: channels[role], svgChannels[role], diffChannels[role]
    const nestedContainers = ['channels', 'svgChannels', 'diffChannels'];
    for (const containerKey of nestedContainers) {
      const container = payload[containerKey];
      if (container && typeof container === 'object') {
        const entry = (container as Record<string, unknown>)[role];
        if (typeof entry === 'string' && entry.length > 0) {
          return { text: entry, wasDeferred: false };
        }
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          for (const k of ['dataText', 'svg', 'svgText', 'off', 'text']) {
            const s = obj[k];
            if (typeof s === 'string' && s.length > 0) {
              return { text: s, wasDeferred: false };
            }
          }
          for (const dk of ['deferredMeshId', 'deferredId']) {
            const deferredId = obj[dk];
            if (typeof deferredId === 'string' && deferredId.length > 0) {
              const resolved = await this.resolveDeferredMesh(deferredId);
              return {
                text: resolved.dataText,
                deferredId,
                wasDeferred: true,
              };
            }
          }
        }
      }
    }

    return { text: null, wasDeferred: false };
  }

  getStderr(): string {
    return this.stderrChunks.join('');
  }

  getProtocolErrors(): string[] {
    return [...this.protocolErrors];
  }

  isExited(): boolean {
    return this.exited;
  }

  async close(
    gracefulTimeoutMs = 4_000,
  ): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; stderr: string }> {
    if (this.closed && this.exited) {
      return { exitCode: this.exitCode, signal: this.exitSignal, stderr: this.getStderr() };
    }
    this.closed = true;

    if (!this.exited) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore broken pipe if child already closed stdin.
      }
    }

    const timedResult = await waitWithTimeout(this.exitPromise, gracefulTimeoutMs);
    if (!timedResult.done && !this.exited) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Ignore already-exited race.
      }
      const afterTerm = await waitWithTimeout(this.exitPromise, 1_000);
      if (!afterTerm.done && !this.exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Ignore already-exited race.
        }
        await waitWithTimeout(this.exitPromise, 1_000);
      }
    }

    return {
      exitCode: this.exitCode,
      signal: this.exitSignal,
      stderr: this.getStderr(),
    };
  }
}

async function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ done: false }), timeoutMs);
      }),
    ]);
    return result;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// E2eGitRepo & E2eSandbox — Isolated Temp Workspaces, Git Repos & Lifecycle
// ---------------------------------------------------------------------------

const DETERMINISTIC_GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'OpenSCAD E2E Test',
  GIT_AUTHOR_EMAIL: 'e2e@openscad.local',
  GIT_COMMITTER_NAME: 'OpenSCAD E2E Test',
  GIT_COMMITTER_EMAIL: 'e2e@openscad.local',
  GIT_TERMINAL_PROMPT: '0',
};

export class E2eGitRepo {
  readonly repoDir: string;

  constructor(repoDir: string) {
    this.repoDir = realpathSync(repoDir);
    this.git(['init', '-b', 'main']);
    this.git(['config', 'user.name', DETERMINISTIC_GIT_ENV.GIT_AUTHOR_NAME]);
    this.git(['config', 'user.email', DETERMINISTIC_GIT_ENV.GIT_AUTHOR_EMAIL]);
    this.git(['config', 'commit.gpgsign', 'false']);
  }

  writeFile(relPath: string, content: string): string {
    const absPath = join(this.repoDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
    return absPath;
  }

  readFile(relPath: string): string {
    return readFileSync(join(this.repoDir, relPath), 'utf8');
  }

  git(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.repoDir,
      encoding: 'utf8',
      env: { ...process.env, ...DETERMINISTIC_GIT_ENV },
    }).trim();
  }

  commitAll(message: string): string {
    this.git(['add', '-A']);
    this.git(['-c', 'commit.gpgsign=false', 'commit', '-m', message]);
    return this.git(['rev-parse', 'HEAD']);
  }

  statusPorcelain(): string {
    return this.git(['status', '--porcelain']);
  }
}

export class E2eSandbox {
  readonly rootDir: string;
  readonly pluginDataDir: string;
  readonly workspaceDir: string;
  readonly tmpDir: string;
  readonly cacheDir: string;
  readonly homeDir: string;
  private readonly sessions: Set<E2eMcpSession>;

  constructor(prefix = 'openscad-e2e-') {
    const rawRoot = mkdtempSync(join(tmpdir(), prefix));
    this.rootDir = realpathSync(rawRoot);
    this.pluginDataDir = join(this.rootDir, 'plugin-data');
    this.workspaceDir = join(this.rootDir, 'workspace');
    this.tmpDir = join(this.rootDir, 'tmp');
    this.cacheDir = join(this.rootDir, 'cache');
    this.homeDir = join(this.rootDir, 'home');
    mkdirSync(this.pluginDataDir, { recursive: true });
    mkdirSync(this.workspaceDir, { recursive: true });
    mkdirSync(this.tmpDir, { recursive: true });
    mkdirSync(this.cacheDir, { recursive: true });
    mkdirSync(this.homeDir, { recursive: true });
    this.sessions = new Set<E2eMcpSession>();
  }

  get iterationsDir(): string {
    return join(this.pluginDataDir, 'iterations');
  }

  get snapshotsDir(): string {
    return join(this.pluginDataDir, 'snapshots');
  }

  writeScadFile(relPath: string, content: string): string {
    const absPath = join(this.workspaceDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
    return absPath;
  }

  readWorkspaceFile(relPath: string): string {
    return readFileSync(join(this.workspaceDir, relPath), 'utf8');
  }

  createGitRepo(subDir = 'repo'): E2eGitRepo {
    const dir = join(this.workspaceDir, subDir);
    mkdirSync(dir, { recursive: true });
    return new E2eGitRepo(dir);
  }

  async startServer(options: McpSessionOptions = {}): Promise<E2eMcpSession> {
    assertBuiltPluginPresent();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PLUGIN_ROOT: PLUGIN_DIR,
      TMPDIR: this.tmpDir,
      XDG_CACHE_HOME: this.cacheDir,
    };

    if (options.pluginData === null) {
      delete env.PLUGIN_DATA;
      env.XDG_DATA_HOME = this.cacheDir;
      env.HOME = this.homeDir;
    } else {
      env.PLUGIN_DATA = options.pluginData ?? this.pluginDataDir;
    }

    if (options.extraEnv) {
      for (const [key, val] of Object.entries(options.extraEnv)) {
        if (val === undefined) {
          delete env[key];
        } else {
          env[key] = val;
        }
      }
    }

    const command = options.useLauncher ? '/bin/sh' : process.execPath;
    const args = options.useLauncher ? [LAUNCHER_SH_PATH] : [MCP_SERVER_PATH];

    const child = spawn(command, args, {
      cwd: this.workspaceDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });

    const session = new E2eMcpSession(child, options.defaultTimeoutMs ?? 30_000);
    this.sessions.add(session);

    const autoInit = options.autoInitialize ?? true;
    if (autoInit) {
      await session.initialize(options.hostMode ?? 'ui');
    }

    return session;
  }

  async restartServer(
    previous: E2eMcpSession,
    options: McpSessionOptions = {},
  ): Promise<E2eMcpSession> {
    const closeResult = await previous.close(4_000);
    this.sessions.delete(previous);
    assert.equal(
      closeResult.exitCode,
      0,
      `Previous MCP server did not exit cleanly (code=${String(closeResult.exitCode)}, signal=${String(closeResult.signal)}). stderr:\n${closeResult.stderr}`,
    );
    assert.deepEqual(
      previous.getProtocolErrors(),
      [],
      `Protocol errors before restart: ${previous.getProtocolErrors().join('; ')}`,
    );
    return this.startServer(options);
  }

  listFilesRecursive(dir: string): string[] {
    if (!existsSync(dir)) {
      return [];
    }
    const found: string[] = [];
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          found.push(full);
        }
      }
    };
    walk(dir);
    return found.sort();
  }

  getDirSizeBytes(dir: string): number {
    let total = 0;
    for (const file of this.listFilesRecursive(dir)) {
      total += statSync(file).size;
    }
    return total;
  }

  removeMatchingFiles(dir: string, predicate: (absPath: string, relPath: string) => boolean): number {
    let removed = 0;
    for (const absPath of this.listFilesRecursive(dir)) {
      const relPath = relative(dir, absPath);
      if (predicate(absPath, relPath)) {
        unlinkSync(absPath);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Opaquely evicts cached OFF/SVG mesh artifacts inside `${PLUGIN_DATA}/iterations`
   * without hardcoding internal filenames — leaves manifests and `.scad` bundles intact.
   */
  evictCachedMeshArtifacts(iterationsDir?: string): number {
    const matcher = (absPath: string, relPath: string): boolean => {
      const lower = relPath.toLowerCase();
      const lowerBase = basename(absPath).toLowerCase();
      if (
        lower.endsWith('.json') ||
        lower.endsWith('.json.gz') ||
        lower.endsWith('.bundle.gz') ||
        lower.endsWith('.scad') ||
        lower.endsWith('.scad.gz') ||
        lower.endsWith('.md') ||
        lowerBase.includes('manifest') ||
        lowerBase.includes('pins') ||
        lowerBase.includes('bundle')
      ) {
        return false;
      }
      if (/\.(off|svg)(\.gz)?$/i.test(lower)) {
        return true;
      }
      try {
        const fileBuf = readFileSync(absPath);
        const raw: Buffer =
          fileBuf.length >= 2 && fileBuf[0] === 0x1f && fileBuf[1] === 0x8b
            ? gunzipSync(fileBuf)
            : fileBuf;
        const head = raw.subarray(0, 1024).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        if (head.startsWith('{') || head.startsWith('[')) {
          return false;
        }
        const nonCommentLine = head
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0 && !line.startsWith('#'));
        if (nonCommentLine !== undefined && /^(?:ST)?C?N?OFF\b/.test(nonCommentLine)) {
          return true;
        }
        let rest = head;
        while (rest.length > 0) {
          const trimmed = rest.trimStart();
          if (trimmed.length !== rest.length) {
            rest = trimmed;
            continue;
          }
          if (rest.startsWith('<?')) {
            const end = rest.indexOf('?>');
            if (end === -1) break;
            rest = rest.slice(end + 2);
            continue;
          }
          if (rest.startsWith('<!--')) {
            const end = rest.indexOf('-->');
            if (end === -1) break;
            rest = rest.slice(end + 3);
            continue;
          }
          if (/^<!DOCTYPE\b/i.test(rest)) {
            const end = rest.indexOf('>');
            if (end === -1) break;
            rest = rest.slice(end + 1);
            continue;
          }
          break;
        }
        if (/^<svg\b/i.test(rest)) {
          return true;
        }
      } catch {
        // Ignore unreadable or non-mesh files.
      }
      return false;
    };

    if (iterationsDir !== undefined) {
      return this.removeMatchingFiles(iterationsDir, matcher);
    }

    let total = this.removeMatchingFiles(this.iterationsDir, matcher);
    const scanWorkspaceHistoryDirs = (dir: string, depth: number): void => {
      if (depth > 4 || !existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name === '.git' || entry.name === 'plugin-data') continue;
        const full = join(dir, entry.name);
        if (entry.name === '.openscad_history') {
          total += this.removeMatchingFiles(full, matcher);
        } else {
          scanWorkspaceHistoryDirs(full, depth + 1);
        }
      }
    };
    scanWorkspaceHistoryDirs(this.rootDir, 0);
    return total;
  }

  findManifestFiles(iterationsDir = this.iterationsDir): string[] {
    const manifests: string[] = [];
    for (const absPath of this.listFilesRecursive(iterationsDir)) {
      const lowerBase = basename(absPath).toLowerCase();
      if (!lowerBase.endsWith('.json')) {
        continue;
      }
      if (lowerBase.includes('pins')) {
        continue;
      }
      if (lowerBase.includes('manifest') || lowerBase.includes('history') || lowerBase.includes('index')) {
        manifests.push(absPath);
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(absPath, 'utf8')) as Record<string, unknown>;
        if (Array.isArray(parsed.iterations)) {
          manifests.push(absPath);
        }
      } catch {
        // Non-JSON or unreadable.
      }
    }
    return manifests;
  }

  async dispose(): Promise<void> {
    const active = [...this.sessions];
    this.sessions.clear();
    await Promise.all(
      active.map(async (session) => {
        try {
          await session.close(2_000);
        } catch {
          // Best-effort cleanup during teardown.
        }
      }),
    );
    try {
      rmSync(this.rootDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir removal.
    }
  }
}

export function createE2eSandbox(prefix = 'openscad-e2e-'): E2eSandbox {
  return new E2eSandbox(prefix);
}

// ---------------------------------------------------------------------------
// Independent Local Geometry & Binary Validators (ZERO src/* Imports)
// ---------------------------------------------------------------------------

/**
 * Pure local ASCII OFF / COFF / NOFF parser returning counts, bounds, face-color flag,
 * and exact signed tetrahedral volume in mm^3.
 */
export function inspectOffMesh(offText: string): OffInspection {
  const cleanedLines: string[] = [];
  for (const rawLine of offText.split(/\r?\n/)) {
    const hashIndex = rawLine.indexOf('#');
    const stripped = (hashIndex >= 0 ? rawLine.slice(0, hashIndex) : rawLine).trim();
    if (stripped.length > 0) {
      cleanedLines.push(stripped);
    }
  }

  if (cleanedLines.length === 0) {
    throw new Error('Empty OFF text');
  }

  const firstTokens = cleanedLines[0].split(/\s+/);
  const header = firstTokens[0];
  if (!/^(?:ST)?C?N?OFF$/.test(header)) {
    throw new Error(`Invalid OFF header: ${header}`);
  }

  let lineCursor = 1;
  let countsTokens: string[];
  if (firstTokens.length >= 3) {
    countsTokens = firstTokens.slice(1);
  } else {
    if (cleanedLines.length < 2) {
      throw new Error('Missing OFF counts line');
    }
    countsTokens = cleanedLines[1].split(/\s+/);
    lineCursor = 2;
  }

  const vertexCount = Number.parseInt(countsTokens[0] ?? '', 10);
  const faceCount = Number.parseInt(countsTokens[1] ?? '', 10);
  if (!Number.isFinite(vertexCount) || !Number.isFinite(faceCount) || vertexCount < 0 || faceCount < 0) {
    throw new Error(`Invalid OFF vertex/face counts: ${countsTokens.join(' ')}`);
  }

  if (vertexCount === 0 || faceCount === 0) {
    return {
      header,
      vertexCount,
      faceCount,
      triangleCount: 0,
      bounds: null,
      hasFaceColors: false,
      volumeMm3: 0,
    };
  }

  const vertices: Array<[number, number, number]> = [];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < vertexCount; i++) {
    const line = cleanedLines[lineCursor++];
    if (!line) {
      throw new Error(`Unexpected EOF reading OFF vertex ${i}/${vertexCount}`);
    }
    const nums = line.split(/\s+/);
    const x = Number.parseFloat(nums[0] ?? '');
    const y = Number.parseFloat(nums[1] ?? '');
    const z = Number.parseFloat(nums[2] ?? '');
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Invalid OFF vertex coordinates at index ${i}: ${line}`);
    }
    vertices.push([x, y, z]);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  let triangleCount = 0;
  let hasFaceColors = false;
  let signedVolume6 = 0;

  for (let f = 0; f < faceCount; f++) {
    const line = cleanedLines[lineCursor++];
    if (!line) {
      throw new Error(`Unexpected EOF reading OFF face ${f}/${faceCount}`);
    }
    const parts = line.split(/\s+/);
    const n = Number.parseInt(parts[0] ?? '', 10);
    if (!Number.isFinite(n) || n < 3 || parts.length < 1 + n) {
      throw new Error(`Invalid OFF face at index ${f}: ${line}`);
    }
    if (parts.length > 1 + n) {
      hasFaceColors = true;
    }
    const i0 = Number.parseInt(parts[1], 10);
    const v0 = vertices[i0];
    if (!v0) {
      throw new Error(`Out-of-range OFF vertex index ${i0}`);
    }
    for (let k = 1; k < n - 1; k++) {
      const i1 = Number.parseInt(parts[1 + k], 10);
      const i2 = Number.parseInt(parts[2 + k], 10);
      const v1 = vertices[i1];
      const v2 = vertices[i2];
      if (!v1 || !v2) {
        throw new Error(`Out-of-range OFF vertex index in face ${f}`);
      }
      const cx = v1[1] * v2[2] - v1[2] * v2[1];
      const cy = v1[2] * v2[0] - v1[0] * v2[2];
      const cz = v1[0] * v2[1] - v1[1] * v2[0];
      signedVolume6 += v0[0] * cx + v0[1] * cy + v0[2] * cz;
      triangleCount++;
    }
  }

  return {
    header,
    vertexCount,
    faceCount,
    triangleCount,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
    hasFaceColors,
    volumeMm3: Math.abs(signedVolume6) / 6,
  };
}

export function inspectSvgDocument(svgText: string): SvgInspection {
  const stripped = svgText.replace(/<!--[\s\S]*?-->/g, '');
  const openMatch = /<svg\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(stripped);
  let validSvg = false;
  let svgAttrs = '';
  let innerBody = '';

  if (openMatch) {
    svgAttrs = openMatch[1] ?? '';
    const openEnd = openMatch.index + openMatch[0].length;
    if (/\/\s*$/.test(svgAttrs)) {
      validSvg = true;
      innerBody = '';
    } else {
      const afterOpen = stripped.slice(openEnd);
      const closeMatch = /<\/svg\s*>/i.exec(afterOpen);
      if (closeMatch) {
        validSvg = true;
        innerBody = afterOpen.slice(0, closeMatch.index);
      }
    }
  }

  const viewBoxMatch = validSvg ? /(?<![\w-])viewBox\s*=\s*["']([^"']+)["']/i.exec(svgAttrs) : null;
  const widthMatch = validSvg ? /(?<![\w-])width\s*=\s*["']([^"']+)["']/i.exec(svgAttrs) : null;
  const heightMatch = validSvg ? /(?<![\w-])height\s*=\s*["']([^"']+)["']/i.exec(svgAttrs) : null;
  const shapes = validSvg
    ? innerBody.match(/<(?:path|polygon|polyline|rect|circle|ellipse|line)\b/gi)
    : null;
  const shapeCount = shapes ? shapes.length : 0;

  return {
    validSvg,
    viewBox: viewBoxMatch ? viewBoxMatch[1] : null,
    width: widthMatch ? widthMatch[1] : null,
    height: heightMatch ? heightMatch[1] : null,
    shapeCount,
    hasGeometry: validSvg && shapeCount > 0,
  };
}

const PNG_CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Builds a structurally valid PNG with magic, IEEE CRC32 IHDR, optional valid tEXt chunk, and IEND.
 */
export function makeValidPngBase64(width = 640, height = 480, extraBytes = 0): string {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bitDepth
  ihdrData[9] = 6; // colorType RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdr = makePngChunk('IHDR', ihdrData);
  const chunks: Buffer[] = [sig, ihdr];
  if (extraBytes > 0) {
    const keyword = Buffer.from('Comment\0', 'ascii');
    const textData =
      extraBytes >= keyword.length
        ? Buffer.concat([keyword, Buffer.alloc(extraBytes - keyword.length, 0x41)])
        : Buffer.alloc(extraBytes, 0x41);
    chunks.push(makePngChunk('tEXt', textData));
  }
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks).toString('base64');
}

// ---------------------------------------------------------------------------
// Viewer HTML & Standalone Preview HTML Inspection Helpers
// ---------------------------------------------------------------------------

export function readBuiltViewerHtml(): string {
  assert.ok(existsSync(VIEWER_HTML_PATH), `Built viewer.html missing at ${VIEWER_HTML_PATH}`);
  return readFileSync(VIEWER_HTML_PATH, 'utf8');
}

export function extractScopedCss(styleBlock: string, selectorPattern: RegExp): string {
  const cleaned = styleBlock.replace(/\/\*[\s\S]*?\*\//g, '');
  const matchedRules: string[] = [];

  const scanCss = (css: string): void => {
    let i = 0;
    const len = css.length;
    while (i < len) {
      while (i < len && /\s/.test(css[i])) i++;
      if (i >= len) break;
      const selectorStart = i;
      let quote: string | null = null;
      let openBrace = -1;
      while (i < len) {
        const ch = css[i];
        if (quote !== null) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i++;
          continue;
        }
        if (ch === ';') {
          i++;
          openBrace = -2;
          break;
        }
        if (ch === '{') {
          openBrace = i;
          break;
        }
        i++;
      }
      if (openBrace === -2) continue;
      if (openBrace === -1) break;

      const selector = css.slice(selectorStart, openBrace).trim();
      let depth = 1;
      i = openBrace + 1;
      quote = null;
      while (i < len && depth > 0) {
        const ch = css[i];
        if (quote !== null) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i++;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
      const closeBrace = i - 1;
      const body = css.slice(openBrace + 1, closeBrace);
      if (selector.startsWith('@') && body.includes('{')) {
        scanCss(body);
      } else if (!selector.startsWith('@') && selectorPattern.test(selector)) {
        matchedRules.push(`${selector} { ${body.trim()} }`);
      }
    }
  };

  scanCss(cleaned);
  return matchedRules.join('\n');
}

function buildElementByIdOpenRegex(id: string): RegExp {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `<([a-zA-Z][\\w-]*)(?=\\s)(?:[^>"']|"[^"]*"|'[^']*')*(?<=[\\s"'])id\\s*=\\s*["']${escaped}["'](?:[^>"']|"[^"]*"|'[^']*')*>`,
    'i',
  );
}

export function extractElementMarkupById(markupHtml: string, id: string): string {
  const cleanedHtml = markupHtml.replace(/<!--[\s\S]*?-->/g, '');
  const openRe = buildElementByIdOpenRegex(id);
  const openMatch = openRe.exec(cleanedHtml);
  if (!openMatch) {
    return '';
  }
  const tagName = openMatch[1];
  if (/\/\s*>$/.test(openMatch[0])) {
    return openMatch[0];
  }
  const tagRe = new RegExp(
    `<(\\/)?${tagName}(?=[\\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>`,
    'gi',
  );
  tagRe.lastIndex = openMatch.index + openMatch[0].length;
  let depth = 1;
  let m: RegExpExecArray | null = tagRe.exec(cleanedHtml);
  while (m !== null) {
    if (m[1] === '/') {
      depth--;
      if (depth === 0) {
        return cleanedHtml.slice(openMatch.index, m.index + m[0].length);
      }
    } else if (!/\/\s*$/.test(m[2] ?? '')) {
      depth++;
    }
    m = tagRe.exec(cleanedHtml);
  }
  return cleanedHtml.slice(openMatch.index);
}

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'do',
  'else',
  'yield',
  'await',
  'export',
  'default',
]);

const JS_CONTROL_FLOW_KEYWORDS = new Set(['if', 'for', 'while', 'with', 'switch', 'catch']);

interface AnalyzedJs {
  /** Equal-length copy of `script` with all `//` and `/*` comments masked by spaces (newlines preserved). */
  noComments: string;
  /** Equal-length copy of `script` with comments, string interiors, template text, and regex interiors masked by spaces. */
  codeOnly: string;
}

function maskPreservingNewlines(text: string): string {
  return text.replace(/[^\n\r]/g, ' ');
}

function analyzeJs(script: string): AnalyzedJs {
  const len = script.length;
  const noComments: string[] = [];
  const codeOnly: string[] = [];
  let mode: 'code' | 'single' | 'double' | 'template' = 'code';
  let braceDepth = 0;
  const templateDepthStack: number[] = [];
  const parenIsControlStack: boolean[] = [];
  let lastTokenKind: 'expr-expected' | 'expr' = 'expr-expected';
  let lastKeyword = '';
  let prevWasDot = false;

  let i = 0;
  while (i < len) {
    const ch = script[i];

    if (mode === 'single' || mode === 'double') {
      const quoteChar = mode === 'single' ? "'" : '"';
      if (ch === '\\' && i + 1 < len) {
        const pair = script.slice(i, i + 2);
        noComments.push(pair);
        codeOnly.push(maskPreservingNewlines(pair));
        i += 2;
        continue;
      }
      noComments.push(ch);
      if (ch === quoteChar) {
        codeOnly.push(ch);
        mode = 'code';
        lastTokenKind = 'expr';
        lastKeyword = '';
        prevWasDot = false;
      } else {
        codeOnly.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
      i++;
      continue;
    }

    if (mode === 'template') {
      if (ch === '\\' && i + 1 < len) {
        const pair = script.slice(i, i + 2);
        noComments.push(pair);
        codeOnly.push(maskPreservingNewlines(pair));
        i += 2;
        continue;
      }
      if (ch === '$' && script[i + 1] === '{') {
        noComments.push('${');
        codeOnly.push('${');
        templateDepthStack.push(braceDepth);
        braceDepth++;
        mode = 'code';
        lastTokenKind = 'expr-expected';
        lastKeyword = '';
        prevWasDot = false;
        i += 2;
        continue;
      }
      noComments.push(ch);
      if (ch === '`') {
        codeOnly.push('`');
        mode = 'code';
        lastTokenKind = 'expr';
        lastKeyword = '';
        prevWasDot = false;
      } else {
        codeOnly.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
      i++;
      continue;
    }

    // mode === 'code'
    if (ch === '/' && script[i + 1] === '/') {
      let end = i + 2;
      while (end < len && script[end] !== '\n' && script[end] !== '\r') end++;
      const spaces = ' '.repeat(end - i);
      noComments.push(spaces);
      codeOnly.push(spaces);
      i = end;
      continue;
    }

    if (ch === '/' && script[i + 1] === '*') {
      const closeIdx = script.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? len : closeIdx + 2;
      const masked = maskPreservingNewlines(script.slice(i, end));
      noComments.push(masked);
      codeOnly.push(masked);
      i = end;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      noComments.push(ch);
      codeOnly.push(ch);
      mode = ch === "'" ? 'single' : ch === '"' ? 'double' : 'template';
      i++;
      continue;
    }

    if (ch === '/') {
      if (lastTokenKind === 'expr-expected') {
        let j = i + 1;
        let inCharClass = false;
        let closed = false;
        while (j < len) {
          const c = script[j];
          if (c === '\n' || c === '\r') break;
          if (c === '\\') {
            if (j + 1 >= len || script[j + 1] === '\n' || script[j + 1] === '\r') break;
            j += 2;
            continue;
          }
          if (inCharClass) {
            if (c === ']') inCharClass = false;
            j++;
            continue;
          }
          if (c === '[') {
            inCharClass = true;
            j++;
            continue;
          }
          if (c === '/') {
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          const rawRegex = script.slice(i, j + 1);
          noComments.push(rawRegex);
          codeOnly.push(`/${' '.repeat(Math.max(0, j - i - 1))}/`);
          i = j + 1;
          while (i < len && /[a-zA-Z]/.test(script[i])) {
            noComments.push(script[i]);
            codeOnly.push(script[i]);
            i++;
          }
          lastTokenKind = 'expr';
          lastKeyword = '';
          prevWasDot = false;
          continue;
        }
      }
      noComments.push('/');
      codeOnly.push('/');
      lastTokenKind = 'expr-expected';
      lastKeyword = '';
      prevWasDot = false;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      noComments.push(ch);
      codeOnly.push(ch);
      i++;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(script[j])) j++;
      const word = script.slice(i, j);
      noComments.push(word);
      codeOnly.push(word);
      if (!prevWasDot && JS_REGEX_PRECEDING_KEYWORDS.has(word)) {
        lastTokenKind = 'expr-expected';
        lastKeyword = word;
      } else if (!prevWasDot && JS_CONTROL_FLOW_KEYWORDS.has(word)) {
        lastTokenKind = 'expr-expected';
        lastKeyword = word;
      } else {
        lastTokenKind = 'expr';
        lastKeyword = '';
      }
      prevWasDot = false;
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(script[i + 1]))) {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z_.]/.test(script[j])) {
        if ((script[j] === 'e' || script[j] === 'E') && (script[j + 1] === '+' || script[j + 1] === '-')) {
          j += 2;
          continue;
        }
        j++;
      }
      const num = script.slice(i, j);
      noComments.push(num);
      codeOnly.push(num);
      lastTokenKind = 'expr';
      lastKeyword = '';
      prevWasDot = false;
      i = j;
      continue;
    }

    if ((ch === '+' && script[i + 1] === '+') || (ch === '-' && script[i + 1] === '-')) {
      const op = script.slice(i, i + 2);
      noComments.push(op);
      codeOnly.push(op);
      lastTokenKind = 'expr';
      lastKeyword = '';
      prevWasDot = false;
      i += 2;
      continue;
    }

    noComments.push(ch);
    codeOnly.push(ch);
    if (ch === '{') {
      braceDepth++;
      lastTokenKind = 'expr-expected';
      lastKeyword = '';
      prevWasDot = false;
    } else if (ch === '}') {
      if (
        templateDepthStack.length > 0 &&
        templateDepthStack[templateDepthStack.length - 1] === braceDepth - 1
      ) {
        braceDepth--;
        templateDepthStack.pop();
        mode = 'template';
      } else {
        braceDepth = Math.max(0, braceDepth - 1);
        lastTokenKind = 'expr-expected';
        lastKeyword = '';
        prevWasDot = false;
      }
    } else if (ch === '(') {
      parenIsControlStack.push(
        lastKeyword === 'if' || lastKeyword === 'while' || lastKeyword === 'for' || lastKeyword === 'with',
      );
      lastTokenKind = 'expr-expected';
      lastKeyword = '';
      prevWasDot = false;
    } else if (ch === ')') {
      const wasControl = parenIsControlStack.pop() ?? false;
      lastTokenKind = wasControl ? 'expr-expected' : 'expr';
      lastKeyword = '';
      prevWasDot = false;
    } else if (ch === ']') {
      lastTokenKind = 'expr';
      lastKeyword = '';
      prevWasDot = false;
    } else if (ch === '.') {
      prevWasDot = true;
      lastTokenKind = 'expr-expected';
      lastKeyword = '';
    } else {
      lastTokenKind = 'expr-expected';
      lastKeyword = '';
      prevWasDot = false;
    }
    i++;
  }

  return {
    noComments: noComments.join(''),
    codeOnly: codeOnly.join(''),
  };
}

export function stripJsComments(script: string): string {
  return analyzeJs(script).noComments;
}

function findMatchingCloseBrace(codeOnly: string, openBrace: number): number {
  let depth = 1;
  for (let i = openBrace + 1; i < codeOnly.length; i++) {
    const ch = codeOnly[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isFunctionBodyOpenBrace(codeOnly: string, openBrace: number): boolean {
  let k = openBrace - 1;
  while (k >= 0 && /\s/.test(codeOnly[k])) k--;
  if (k < 0) return false;
  if (codeOnly[k] === '>' && k > 0 && codeOnly[k - 1] === '=') {
    return true;
  }
  if (codeOnly[k] !== ')') {
    return false;
  }
  let parenDepth = 1;
  let j = k - 1;
  while (j >= 0 && parenDepth > 0) {
    if (codeOnly[j] === ')') parenDepth++;
    else if (codeOnly[j] === '(') parenDepth--;
    j--;
  }
  if (parenDepth !== 0) return false;
  let wEnd = j;
  while (wEnd >= 0 && /\s/.test(codeOnly[wEnd])) wEnd--;
  if (wEnd >= 0 && codeOnly[wEnd] === '*') {
    wEnd--;
    while (wEnd >= 0 && /\s/.test(codeOnly[wEnd])) wEnd--;
  }
  if (wEnd < 0) return false;
  let wStart = wEnd;
  while (wStart >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[wStart])) wStart--;
  const ident = codeOnly.slice(wStart + 1, wEnd + 1);
  if (ident.length === 0) return false;
  return !JS_CONTROL_FLOW_KEYWORDS.has(ident);
}

function isIifeWrapper(codeOnly: string, closeBrace: number): boolean {
  let j = closeBrace + 1;
  while (j < codeOnly.length && /\s/.test(codeOnly[j])) j++;
  if (codeOnly[j] === '(') return true;
  if (codeOnly[j] === ')') {
    j++;
    while (j < codeOnly.length && /\s/.test(codeOnly[j])) j++;
    return codeOnly[j] === '(';
  }
  return false;
}

interface BraceSpan {
  openBrace: number;
  closeBrace: number;
}

const JS_NON_BINDING_KEYWORDS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'this',
  'super',
  'arguments',
  'void',
  'typeof',
  'new',
  'delete',
  'in',
  'of',
  'instanceof',
  'function',
  'class',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'break',
  'continue',
  'throw',
  'try',
  'catch',
  'finally',
  'let',
  'const',
  'var',
  'async',
  'await',
  'yield',
  'NaN',
  'Infinity',
]);

const XRAY_DISCOVERY_EXCLUDED = new Set([
  ...JS_NON_BINDING_KEYWORDS,
  'Boolean',
  'Number',
  'String',
  'Object',
  'Array',
  'window',
  'document',
  'globalThis',
]);

function extractBalancedMethodSpan(codeOnly: string, methodName: string): BraceSpan | null {
  const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`(?<![A-Za-z0-9_$.])${escaped}\\s*\\(`, 'g');
  const len = codeOnly.length;

  let match: RegExpExecArray | null = headerRe.exec(codeOnly);
  while (match !== null) {
    let i = match.index + match[0].length;
    let parenDepth = 1;
    while (i < len && parenDepth > 0) {
      const ch = codeOnly[i];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      i++;
    }
    if (parenDepth !== 0) {
      match = headerRe.exec(codeOnly);
      continue;
    }

    while (i < len && /\s/.test(codeOnly[i])) i++;
    if (codeOnly[i] !== '{') {
      match = headerRe.exec(codeOnly);
      continue;
    }

    const closeBrace = findMatchingCloseBrace(codeOnly, i);
    if (closeBrace !== -1) {
      return { openBrace: i, closeBrace };
    }
    match = headerRe.exec(codeOnly);
  }

  return null;
}

/**
 * Extracts the comment-stripped balanced `{ ... }` body of a class method or function definition
 * from JS (resilient to comments, strings, templates, regex literals, and `esbuild --minify`).
 */
export function extractBalancedMethodBody(script: string, methodName: string): string | null {
  const { noComments, codeOnly } = analyzeJs(script);
  const span = extractBalancedMethodSpan(codeOnly, methodName);
  return span ? noComments.slice(span.openBrace + 1, span.closeBrace) : null;
}

function findFunctionHeaderStart(codeOnly: string, openBrace: number): number {
  let k = openBrace - 1;
  while (k >= 0 && /\s/.test(codeOnly[k])) k--;
  if (k < 0) return openBrace;

  let start: number;
  if (codeOnly[k] === '>' && k > 0 && codeOnly[k - 1] === '=') {
    // Arrow function: `(params) => {` or `param => {`
    let p = k - 2;
    while (p >= 0 && /\s/.test(codeOnly[p])) p--;
    if (p >= 0 && codeOnly[p] === ')') {
      let depth = 1;
      p--;
      while (p >= 0 && depth > 0) {
        if (codeOnly[p] === ')') depth++;
        else if (codeOnly[p] === '(') depth--;
        p--;
      }
      start = p + 1;
    } else {
      while (p >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[p])) p--;
      start = p + 1;
    }
  } else if (codeOnly[k] === ')') {
    // Function declaration/expression or method: `[async] [function] [*] [name](...) {`
    let depth = 1;
    let p = k - 1;
    while (p >= 0 && depth > 0) {
      if (codeOnly[p] === ')') depth++;
      else if (codeOnly[p] === '(') depth--;
      p--;
    }
    while (p >= 0 && /\s/.test(codeOnly[p])) p--;
    while (p >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[p])) p--;
    while (p >= 0 && /\s/.test(codeOnly[p])) p--;
    if (p >= 0 && codeOnly[p] === '*') {
      p--;
    }
    start = p + 1;
    let q = p;
    while (q >= 0 && /\s/.test(codeOnly[q])) q--;
    const qEnd = q;
    while (q >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[q])) q--;
    if (codeOnly.slice(q + 1, qEnd + 1) === 'function') {
      start = q + 1;
    }
  } else {
    return openBrace;
  }

  let q = start - 1;
  while (q >= 0 && /\s/.test(codeOnly[q])) q--;
  const qEnd = q;
  while (q >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[q])) q--;
  const mod = codeOnly.slice(q + 1, qEnd + 1);
  if (mod === 'async' || mod === 'static' || mod === 'get' || mod === 'set') {
    start = q + 1;
  }
  return start;
}

function isArrayIterationCallback(codeOnly: string, openBrace: number): boolean {
  const headerStart = findFunctionHeaderStart(codeOnly, openBrace);
  const before = codeOnly.slice(Math.max(0, headerStart - 64), headerStart);
  return /(?:\?\.|\.)\s*(?:forEach|map|filter|flatMap|reduce)\s*\(\s*\(?$/.test(before);
}

function isTopLevelAppWrapper(noComments: string, codeOnly: string, span: BraceSpan): boolean {
  if (isIifeWrapper(codeOnly, span.closeBrace)) {
    return true;
  }
  if (span.closeBrace - span.openBrace > 12_000) {
    return true;
  }
  const headerStart = findFunctionHeaderStart(codeOnly, span.openBrace);
  const directBefore = codeOnly.slice(Math.max(0, headerStart - 48), headerStart);
  if (/\.\s*(?:onload|onreadystatechange)\s*=\s*$/.test(directBefore)) {
    return true;
  }
  let depth = 0;
  for (let p = headerStart - 1; p >= 0; p--) {
    const ch = codeOnly[p];
    if (ch === ')' || ch === ']' || ch === '}') {
      depth++;
    } else if (ch === '(') {
      if (depth > 0) {
        depth--;
        continue;
      }
      const calleePrefix = codeOnly.slice(Math.max(0, p - 40), p);
      if (/(?:\.|\b)(?:addEventListener|attachEvent|ready)\s*$/.test(calleePrefix)) {
        const argPrefix = noComments.slice(p + 1, headerStart);
        if (
          /\bready\s*$/.test(calleePrefix) ||
          /^\s*["'`](?:DOMContentLoaded|load|readystatechange)["'`]\s*,/i.test(argPrefix)
        ) {
          return true;
        }
      }
      break;
    } else if (depth === 0 && (ch === ';' || ch === '{')) {
      break;
    }
  }
  return false;
}

function findEnclosingFunctionSpan(
  codeOnly: string,
  pos: number,
  skipIife = true,
): BraceSpan | null {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = codeOnly[i];
    if (ch === '}') {
      depth++;
    } else if (ch === '{') {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (!isFunctionBodyOpenBrace(codeOnly, i)) {
        continue;
      }
      const closeBrace = findMatchingCloseBrace(codeOnly, i);
      if (closeBrace === -1 || closeBrace < pos) {
        return null;
      }
      if (skipIife && isIifeWrapper(codeOnly, closeBrace)) {
        continue;
      }
      return { openBrace: i, closeBrace };
    }
  }
  return null;
}

function extractBindingIdentifiers(pattern: string): Set<string> {
  const names = new Set<string>();
  const len = pattern.length;
  const stack: Array<'{' | '[' | '('> = [];
  let skippingDefault = false;
  let defaultDepth = 0;

  let i = 0;
  while (i < len) {
    const ch = pattern[i];
    if (skippingDefault) {
      if (ch === '{' || ch === '[' || ch === '(') {
        defaultDepth++;
      } else if (ch === '}' || ch === ']' || ch === ')') {
        if (defaultDepth > 0) {
          defaultDepth--;
        } else {
          skippingDefault = false;
          continue;
        }
      } else if (ch === ',' && defaultDepth === 0) {
        skippingDefault = false;
      }
      i++;
      continue;
    }

    if (ch === '{' || ch === '[' || ch === '(') {
      stack.push(ch);
      i++;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      stack.pop();
      i++;
      continue;
    }
    if (ch === '=') {
      skippingDefault = true;
      defaultDepth = 0;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(pattern[j])) j++;
      const word = pattern.slice(i, j);
      let k = j;
      while (k < len && /\s/.test(pattern[k])) k++;
      const inObjectPattern = stack.length > 0 && stack[stack.length - 1] === '{';
      if (!(inObjectPattern && pattern[k] === ':') && !JS_NON_BINDING_KEYWORDS.has(word)) {
        names.add(word);
      }
      i = j;
      continue;
    }
    i++;
  }
  return names;
}

function extractFunctionParamNames(codeOnly: string, openBrace: number): Set<string> {
  let k = openBrace - 1;
  while (k >= 0 && /\s/.test(codeOnly[k])) k--;
  if (k < 0) return new Set();
  if (codeOnly[k] === '>' && k > 0 && codeOnly[k - 1] === '=') {
    let p = k - 2;
    while (p >= 0 && /\s/.test(codeOnly[p])) p--;
    if (p >= 0 && codeOnly[p] === ')') {
      const closeParen = p;
      let depth = 1;
      p--;
      while (p >= 0 && depth > 0) {
        if (codeOnly[p] === ')') depth++;
        else if (codeOnly[p] === '(') depth--;
        p--;
      }
      return extractBindingIdentifiers(codeOnly.slice(p + 2, closeParen));
    }
    const end = p + 1;
    while (p >= 0 && /[A-Za-z0-9_$]/.test(codeOnly[p])) p--;
    return extractBindingIdentifiers(codeOnly.slice(p + 1, end));
  }
  if (codeOnly[k] === ')') {
    const closeParen = k;
    let depth = 1;
    let p = k - 1;
    while (p >= 0 && depth > 0) {
      if (codeOnly[p] === ')') depth++;
      else if (codeOnly[p] === '(') depth--;
      p--;
    }
    return extractBindingIdentifiers(codeOnly.slice(p + 2, closeParen));
  }
  return new Set();
}

function extractLocalDeclaredNames(bodyCodeOnly: string): Set<string> {
  const names = new Set<string>();
  const len = bodyCodeOnly.length;

  const declRe = /(?<![A-Za-z0-9_$.])\b(?:let|const|var)\b/g;
  let m: RegExpExecArray | null = declRe.exec(bodyCodeOnly);
  while (m !== null) {
    let i = m.index + m[0].length;
    while (i < len) {
      while (i < len && /\s/.test(bodyCodeOnly[i])) i++;
      if (i >= len) break;
      const patStart = i;
      let patDepth = 0;
      while (i < len) {
        const ch = bodyCodeOnly[i];
        if (ch === '{' || ch === '[' || ch === '(') {
          patDepth++;
        } else if (ch === '}' || ch === ']' || ch === ')') {
          if (patDepth > 0) patDepth--;
          else break;
        } else if (patDepth === 0) {
          if (ch === '=' || ch === ',' || ch === ';' || ch === '\n' || ch === '\r') {
            break;
          }
          if (
            (ch === 'i' &&
              bodyCodeOnly.slice(i, i + 2) === 'in' &&
              /\s/.test(bodyCodeOnly[i - 1] ?? '') &&
              /[\s([{]/.test(bodyCodeOnly[i + 2] ?? '')) ||
            (ch === 'o' &&
              bodyCodeOnly.slice(i, i + 2) === 'of' &&
              /\s/.test(bodyCodeOnly[i - 1] ?? '') &&
              /[\s([{]/.test(bodyCodeOnly[i + 2] ?? ''))
          ) {
            break;
          }
        }
        i++;
      }
      const pat = bodyCodeOnly.slice(patStart, i).trim();
      if (pat.length > 0) {
        for (const n of extractBindingIdentifiers(pat)) {
          names.add(n);
        }
      }
      while (i < len && (bodyCodeOnly[i] === ' ' || bodyCodeOnly[i] === '\t')) i++;
      if (i >= len) break;
      if (bodyCodeOnly[i] === '=') {
        i++;
        let exprDepth = 0;
        let lastNonWs = '=';
        while (i < len) {
          const ch = bodyCodeOnly[i];
          if (ch === '{' || ch === '[' || ch === '(') {
            exprDepth++;
            lastNonWs = ch;
          } else if (ch === '}' || ch === ']' || ch === ')') {
            if (exprDepth > 0) {
              exprDepth--;
              lastNonWs = ch;
            } else {
              break;
            }
          } else if (exprDepth === 0) {
            if (ch === ',' || ch === ';') {
              break;
            }
            if (ch === '\n' || ch === '\r') {
              let look = i + 1;
              while (look < len && /\s/.test(bodyCodeOnly[look])) look++;
              const nextCh = bodyCodeOnly[look] ?? '';
              const prevContinues = /[=+\-*/%&|^?:,.!(]/.test(lastNonWs);
              const nextContinues = /^[.,?:&|+\-*/=]/.test(nextCh);
              if (!prevContinues && !nextContinues) {
                break;
              }
            }
          }
          if (!/\s/.test(ch)) {
            lastNonWs = ch;
          }
          i++;
        }
      }
      if (i < len && bodyCodeOnly[i] === ',') {
        i++;
        continue;
      }
      break;
    }
    m = declRe.exec(bodyCodeOnly);
  }

  const catchRe = /(?<![A-Za-z0-9_$.])\bcatch\s*\(([^)]+)\)/g;
  let cm: RegExpExecArray | null = catchRe.exec(bodyCodeOnly);
  while (cm !== null) {
    for (const n of extractBindingIdentifiers(cm[1] ?? '')) {
      names.add(n);
    }
    cm = catchRe.exec(bodyCodeOnly);
  }

  const fnClassRe = /(?<![A-Za-z0-9_$.])\b(?:function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/g;
  let fm: RegExpExecArray | null = fnClassRe.exec(bodyCodeOnly);
  while (fm !== null) {
    const id = fm[1];
    if (id && !JS_NON_BINDING_KEYWORDS.has(id)) {
      names.add(id);
    }
    fm = fnClassRe.exec(bodyCodeOnly);
  }

  return names;
}

function maskNestedFunctionsInSpan(
  codeOnly: string,
  span: BraceSpan,
  keepArrayCallbacks: boolean,
): string {
  const start = span.openBrace + 1;
  const end = span.closeBrace;
  const chars = codeOnly.slice(start, end).split('');
  let i = start;
  while (i < end) {
    if (codeOnly[i] === '{' && isFunctionBodyOpenBrace(codeOnly, i)) {
      const close = findMatchingCloseBrace(codeOnly, i);
      if (close !== -1 && close < end) {
        if (keepArrayCallbacks && isArrayIterationCallback(codeOnly, i)) {
          i++;
          continue;
        }
        const headerStart = Math.max(start, findFunctionHeaderStart(codeOnly, i));
        for (let k = headerStart; k <= close; k++) {
          const c = codeOnly[k];
          chars[k - start] = c === '\n' || c === '\r' ? c : ' ';
        }
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return chars.join('');
}

function maskSubSpanInBody(
  bodyText: string,
  outerSpan: BraceSpan,
  innerSpan: BraceSpan,
  codeOnly: string,
): string {
  const outerStart = outerSpan.openBrace + 1;
  const subStart = Math.max(outerStart, findFunctionHeaderStart(codeOnly, innerSpan.openBrace));
  const subEnd = Math.min(outerSpan.closeBrace - 1, innerSpan.closeBrace);
  if (subStart > subEnd) {
    return bodyText;
  }
  const chars = bodyText.split('');
  for (let k = subStart; k <= subEnd; k++) {
    const idx = k - outerStart;
    if (idx >= 0 && idx < chars.length) {
      const c = chars[idx];
      chars[idx] = c === '\n' || c === '\r' ? c : ' ';
    }
  }
  return chars.join('');
}

function mergeSets(...sets: ReadonlyArray<ReadonlySet<string>>): Set<string> {
  const out = new Set<string>();
  for (const s of sets) {
    for (const v of s) out.add(v);
  }
  return out;
}

function unwrapBooleanExpr(expr: string): string {
  let cur = expr.trim();
  for (let iter = 0; iter < 8; iter++) {
    let next = cur;
    while (next.startsWith('!')) {
      next = next.slice(1).trim();
    }
    if (next.startsWith('(') && next.endsWith(')')) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < next.length - 1; i++) {
        if (next[i] === '(') depth++;
        else if (next[i] === ')') {
          depth--;
          if (depth === 0) {
            wrapsAll = false;
            break;
          }
        }
      }
      if (wrapsAll) {
        next = next.slice(1, -1).trim();
      }
    }
    const boolMatch = /^Boolean\s*\(([\s\S]*)\)$/.exec(next);
    if (boolMatch) {
      next = (boolMatch[1] ?? '').trim();
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function findConciseArrowScope(
  codeOnly: string,
  pos: number,
): { params: Set<string>; body: string; start: number } | null {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = codeOnly[i];
    if (ch === ')' || ch === ']' || ch === '}') {
      depth++;
    } else if (ch === '(') {
      if (depth > 0) {
        depth--;
        continue;
      }
      let k = i - 1;
      while (k >= 0 && /\s/.test(codeOnly[k])) k--;
      if (k > 0 && codeOnly[k] === '>' && codeOnly[k - 1] === '=') {
        // Find matching ')' for this '('
        let closeParen = -1;
        let pDepth = 1;
        for (let j = i + 1; j < codeOnly.length; j++) {
          if (codeOnly[j] === '(') pDepth++;
          else if (codeOnly[j] === ')') {
            pDepth--;
            if (pDepth === 0) {
              closeParen = j;
              break;
            }
          }
        }
        if (closeParen !== -1 && closeParen >= pos) {
          const params = extractFunctionParamNames(codeOnly, i);
          return {
            params,
            body: codeOnly.slice(i + 1, closeParen),
            start: i,
          };
        }
      }
      break;
    } else if (depth === 0 && (ch === '{' || ch === ';')) {
      break;
    }
  }
  return null;
}

function collectAssignmentsInBody(bodyCodeOnly: string): Array<{ target: string; rhs: string }> {
  const results: Array<{ target: string; rhs: string }> = [];
  const assignRe = /(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
  const len = bodyCodeOnly.length;
  let m: RegExpExecArray | null = assignRe.exec(bodyCodeOnly);
  while (m !== null) {
    const target = m[1] ?? '';
    let i = m.index + m[0].length;
    const rhsStart = i;
    let depth = 0;
    while (i < len) {
      const ch = bodyCodeOnly[i];
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth > 0) depth--;
        else break;
      } else if (depth === 0 && (ch === ';' || ch === ',' || ch === '\n' || ch === '\r')) {
        break;
      }
      i++;
    }
    const rhs = bodyCodeOnly.slice(rhsStart, i).trim();
    if (target.length > 0 && rhs.length > 0) {
      results.push({ target, rhs });
    }
    m = assignRe.exec(bodyCodeOnly);
  }
  return results;
}

function discoverXRayStateVariables(codeOnly: string): Set<string> {
  const discovered = new Set<string>();
  const callRe = /(?:\?\.|\.)\s*setXRayMode\s*\(/g;
  const len = codeOnly.length;

  let m: RegExpExecArray | null = callRe.exec(codeOnly);
  while (m !== null) {
    const openParen = m.index + m[0].length - 1;
    let pDepth = 1;
    let i = openParen + 1;
    let firstArgEnd = -1;
    let closeParen = -1;
    while (i < len && pDepth > 0) {
      const ch = codeOnly[i];
      if (ch === '(' || ch === '[' || ch === '{') {
        pDepth++;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        pDepth--;
        if (pDepth === 0) {
          closeParen = i;
          break;
        }
      } else if (ch === ',' && pDepth === 1 && firstArgEnd === -1) {
        firstArgEnd = i;
      }
      i++;
    }
    if (closeParen === -1) {
      m = callRe.exec(codeOnly);
      continue;
    }

    const argExpr = codeOnly.slice(openParen + 1, firstArgEnd === -1 ? closeParen : firstArgEnd).trim();
    const unwrapped = unwrapBooleanExpr(argExpr);

    const blockSetter = findEnclosingFunctionSpan(codeOnly, m.index, true);
    const conciseSetter = findConciseArrowScope(codeOnly, m.index);
    let setterBody = '';
    let setterLocals = new Set<string>();
    if (conciseSetter !== null && (blockSetter === null || conciseSetter.start > blockSetter.openBrace)) {
      setterBody = conciseSetter.body;
      setterLocals = mergeSets(conciseSetter.params, extractLocalDeclaredNames(setterBody));
    } else if (blockSetter !== null) {
      setterBody = maskNestedFunctionsInSpan(codeOnly, blockSetter, false);
      setterLocals = mergeSets(
        extractFunctionParamNames(codeOnly, blockSetter.openBrace),
        extractLocalDeclaredNames(setterBody),
      );
    }

    const assignArgMatch = /^([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([\s\S]+)$/.exec(unwrapped);
    if (assignArgMatch) {
      const lhs = assignArgMatch[1] ?? '';
      const rhs = unwrapBooleanExpr(assignArgMatch[2] ?? '');
      if (lhs && !XRAY_DISCOVERY_EXCLUDED.has(lhs) && !setterLocals.has(lhs)) {
        discovered.add(lhs);
      }
      if (/^[A-Za-z_$][\w$]*$/.test(rhs) && !XRAY_DISCOVERY_EXCLUDED.has(rhs) && !setterLocals.has(rhs)) {
        discovered.add(rhs);
      }
    } else if (/^[A-Za-z_$][\w$]*$/.test(unwrapped) && !XRAY_DISCOVERY_EXCLUDED.has(unwrapped)) {
      if (!setterLocals.has(unwrapped)) {
        discovered.add(unwrapped);
      } else if (setterBody.length > 0) {
        // Trace setter wrapper (e.g. `function Ft(e){Xe=e,r.setXRayMode(e)}`) to outer module variable(s)
        const assignments = collectAssignmentsInBody(setterBody);
        const linkedLocals = new Set<string>([unwrapped]);
        for (const { target, rhs } of assignments) {
          if (target === unwrapped) {
            for (const local of setterLocals) {
              const esc = local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (new RegExp(`(?<![A-Za-z0-9_$.])${esc}(?![A-Za-z0-9_$:])`).test(rhs)) {
                linkedLocals.add(local);
              }
            }
          }
        }
        for (const { target, rhs } of assignments) {
          if (XRAY_DISCOVERY_EXCLUDED.has(target) || setterLocals.has(target)) {
            continue;
          }
          for (const linked of linkedLocals) {
            const esc = linked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`(?<![A-Za-z0-9_$.])${esc}(?![A-Za-z0-9_$:])`).test(rhs)) {
              discovered.add(target);
              break;
            }
          }
        }
      }
    }

    m = callRe.exec(codeOnly);
  }

  return discovered;
}

/**
 * Locates the smallest non-IIFE enclosing function/method/arrow `{ ... }` body (comment-stripped)
 * containing an anchor match in JS code.
 */
export function extractEnclosingFunctionAround(script: string, anchorRe: RegExp): string | null {
  const { noComments, codeOnly } = analyzeJs(script);
  const flags = anchorRe.flags.includes('g') ? anchorRe.flags : `${anchorRe.flags}g`;
  const re = new RegExp(anchorRe.source, flags);

  let bestStart = -1;
  let bestEnd = -1;
  let bestLen = Infinity;

  let m: RegExpExecArray | null = re.exec(codeOnly);
  while (m !== null) {
    const mStart = m.index;
    const mEnd = mStart + m[0].length;

    let depth = 0;
    for (let i = mStart - 1; i >= 0; i--) {
      const ch = codeOnly[i];
      if (ch === '}') {
        depth++;
      } else if (ch === '{') {
        if (depth > 0) {
          depth--;
          continue;
        }
        if (!isFunctionBodyOpenBrace(codeOnly, i)) {
          continue;
        }
        const closeBrace = findMatchingCloseBrace(codeOnly, i);
        if (closeBrace === -1) {
          break;
        }
        if (closeBrace < mEnd || isIifeWrapper(codeOnly, closeBrace)) {
          continue;
        }
        const spanLen = closeBrace - i;
        if (spanLen < bestLen) {
          bestLen = spanLen;
          bestStart = i + 1;
          bestEnd = closeBrace;
        }
        break;
      }
    }

    re.lastIndex = mStart + 1;
    m = re.exec(codeOnly);
  }

  return bestStart !== -1 ? noComments.slice(bestStart, bestEnd) : null;
}

/**
 * Verifies X-Ray pin occlusion bypass in built `viewer.html` via semantic identifier resolution
 * (immune to comments, strings, unrelated X-Ray toolbar calls, DOMContentLoaded wrappers,
 * non-X-Ray `if`/`!`/`&&`/`||` occlusion guards, and `esbuild --minify` variable mangling):
 * returns true iff EITHER `Renderer3D.isPointOccluded` checks X-Ray state OR a qualified
 * pin-callout function scope (`normX` + `.isPointOccluded(`) references an explicit X-Ray symbol
 * or an unshadowed module-level X-Ray state variable discovered from `.setXRayMode(...)`.
 */
export function hasXRayPinOcclusionBypass(scriptBlock: string): boolean {
  const { noComments, codeOnly } = analyzeJs(scriptBlock);
  const explicitXRayRe = /\b(?:isXRayActive|isXRayMode|xrayMode)\b/;

  // 1. Renderer3D.isPointOccluded body in codeOnly (immune to comments & string literals)
  const occludedSpan = extractBalancedMethodSpan(codeOnly, 'isPointOccluded');
  if (occludedSpan !== null) {
    const occludedCode = codeOnly.slice(occludedSpan.openBrace + 1, occludedSpan.closeBrace);
    if (explicitXRayRe.test(occludedCode)) {
      return true;
    }
  }

  // 2. Locate qualified pin-callout scopes anchored strictly on `.isPointOccluded(`
  //    without bridging separate functions inside outer DOMContentLoaded / IIFE wrappers.
  interface CalloutCandidate {
    inner: BraceSpan;
    outer: BraceSpan | null;
  }
  const candidates: CalloutCandidate[] = [];
  const seenKeys = new Set<string>();
  const occRe = /(?:\?\.|\.)\s*isPointOccluded\s*\(/g;
  let occMatch: RegExpExecArray | null = occRe.exec(codeOnly);
  while (occMatch !== null) {
    const inner = findEnclosingFunctionSpan(codeOnly, occMatch.index, true);
    if (inner !== null && !isTopLevelAppWrapper(noComments, codeOnly, inner)) {
      let outer: BraceSpan | null = null;
      if (isArrayIterationCallback(codeOnly, inner.openBrace)) {
        const parent = findEnclosingFunctionSpan(codeOnly, inner.openBrace, true);
        if (parent !== null && !isTopLevelAppWrapper(noComments, codeOnly, parent)) {
          outer = parent;
        }
      }
      const key = `${inner.openBrace}:${inner.closeBrace}:${outer ? outer.openBrace : -1}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        const innerCode = maskNestedFunctionsInSpan(codeOnly, inner, true);
        let qualifies = /\bnormX\b/.test(innerCode);
        if (!qualifies && outer !== null) {
          const outerOwnCode = maskNestedFunctionsInSpan(codeOnly, outer, true);
          qualifies = /\bnormX\b/.test(outerOwnCode);
        }
        if (qualifies) {
          candidates.push({ inner, outer });
        }
      }
    }
    occMatch = occRe.exec(codeOnly);
  }

  if (candidates.length === 0) {
    return false;
  }

  // 3. Explicit unmangled X-Ray API/property names inside qualified callout scope(s)
  for (const cand of candidates) {
    const innerCode = maskNestedFunctionsInSpan(codeOnly, cand.inner, true);
    if (explicitXRayRe.test(innerCode)) {
      return true;
    }
    if (cand.outer !== null) {
      const outerOwnCode = maskNestedFunctionsInSpan(codeOnly, cand.outer, true);
      if (explicitXRayRe.test(outerOwnCode)) {
        return true;
      }
    }
  }

  // 4. Semantic resolution of (possibly minified) module-level X-Ray variable(s) from `.setXRayMode(...)`
  const discoveredVars = discoverXRayStateVariables(codeOnly);
  if (discoveredVars.size === 0) {
    return false;
  }

  for (const cand of candidates) {
    const outerOwnForLocals = cand.outer
      ? maskNestedFunctionsInSpan(codeOnly, cand.outer, false)
      : '';
    const outerShadowed = cand.outer
      ? mergeSets(
          extractFunctionParamNames(codeOnly, cand.outer.openBrace),
          extractLocalDeclaredNames(outerOwnForLocals),
        )
      : new Set<string>();
    const innerOwnCode = maskNestedFunctionsInSpan(codeOnly, cand.inner, false);
    const innerShadowed = mergeSets(
      outerShadowed,
      extractFunctionParamNames(codeOnly, cand.inner.openBrace),
      extractLocalDeclaredNames(innerOwnCode),
    );
    const outerOwnCode = cand.outer
      ? maskSubSpanInBody(
          maskNestedFunctionsInSpan(codeOnly, cand.outer, true),
          cand.outer,
          cand.inner,
          codeOnly,
        )
      : '';

    for (const ident of discoveredVars) {
      const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const identRe = new RegExp(`(?<![A-Za-z0-9_$.])${escaped}(?![A-Za-z0-9_$:])`);
      if (!innerShadowed.has(ident) && identRe.test(innerOwnCode)) {
        return true;
      }
      if (cand.outer !== null && !outerShadowed.has(ident) && identRe.test(outerOwnCode)) {
        return true;
      }
    }
  }

  return false;
}

export function inspectViewerHtml(html: string): ViewerHtmlInspection {
  const styleMatches = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
  const styleBlock = styleMatches.map((m) => m[1] ?? '').join('\n');
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const scriptBlock = scriptMatches.map((m) => m[1] ?? '').join('\n');
  const strippedScriptBlock = stripJsComments(scriptBlock);
  const markupHtml = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const timelineCss = extractScopedCss(
    styleBlock,
    /#history-drawer|\bhistory[\w-]*|\btimeline[\w-]*|\bvslider[\w-]*|\bsplit[\w-]*/i,
  );
  const timelineTickCss = extractScopedCss(
    styleBlock,
    /\btimeline[\w-]*(?:tick|item|node|step)(?![A-Za-z0-9_-])/i,
  );
  const timelineMarkup = [
    extractElementMarkupById(markupHtml, 'history-drawer'),
    extractElementMarkupById(markupHtml, 'hud-diff'),
    extractElementMarkupById(markupHtml, 'diff-mode-bar'),
    extractElementMarkupById(markupHtml, 'split-curtain'),
  ]
    .filter(Boolean)
    .join('\n');

  const hasLicenseHeader =
    html.includes('Copyright (c) 2026 Hugo Drumond Jacob') &&
    html.includes('SPDX-License-Identifier: MIT');
  const hasInnerCspMeta = /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(html);

  return {
    html,
    markupHtml,
    byteLength: Buffer.byteLength(html, 'utf8'),
    styleBlock,
    timelineCss,
    timelineTickCss,
    timelineMarkup,
    scriptBlock,
    strippedScriptBlock,
    hasElementId(id: string): boolean {
      return buildElementByIdOpenRegex(id).test(markupHtml);
    },
    getElementIndex(id: string): number {
      return buildElementByIdOpenRegex(id).exec(markupHtml)?.index ?? -1;
    },
    hasToken(token: string): boolean {
      return html.includes(token);
    },
    hasLicenseHeader,
    hasInnerCspMeta,
  };
}

export function parseStandalonePreviewHtml<T = Record<string, unknown>>(
  filePathOrHtml: string,
): ParsedStandalonePreviewHtml<T> {
  const html = /<!doctype\s+html|<html\b/i.test(filePathOrHtml)
    ? filePathOrHtml
    : readFileSync(filePathOrHtml, 'utf8');

  let rawJson: string | undefined;
  for (const scriptMatch of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = scriptMatch[1] ?? '';
    const assignMatch =
      /^\s*window\.__OPENSCAD_PRELOADED_PAYLOAD__\s*=\s*([\s\S]*?)\s*;?\s*$/.exec(body);
    if (assignMatch && typeof assignMatch[1] === 'string') {
      rawJson = assignMatch[1];
      break;
    }
  }

  if (rawJson === undefined) {
    assert.fail(
      'Standalone HTML missing <script>window.__OPENSCAD_PRELOADED_PAYLOAD__ = ...;</script> block',
    );
  }
  const hasUnescapedClosingScriptInPreload = /<\/script/i.test(rawJson);
  const payload = JSON.parse(rawJson) as T;

  return {
    html,
    byteLength: Buffer.byteLength(html, 'utf8'),
    rawJson,
    payload,
    hasUnescapedClosingScriptInPreload,
  };
}

function getTimelineObject(sc: Record<string, unknown>): Record<string, unknown> | undefined {
  const tl = sc.timeline;
  return tl && typeof tl === 'object' && !Array.isArray(tl)
    ? (tl as Record<string, unknown>)
    : undefined;
}

export function extractStandaloneTimeline(
  payload: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const timeline = getTimelineObject(payload);
  const candidate =
    payload.standaloneEntries ??
    timeline?.standaloneEntries ??
    payload.standaloneIterations ??
    payload.standaloneTimeline ??
    payload.timelineIterations ??
    payload.iterations ??
    timeline?.iterations;
  if (!Array.isArray(candidate)) {
    assert.fail(
      `Standalone preloaded payload missing embedded timeline array (keys=${Object.keys(payload).join(',')})`,
    );
  }
  return candidate as Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Response Contract Extraction & Strict Narrowing Helpers
// ---------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(() => {
      resolveDelay();
    }, ms);
  });
}

export function requireDefined<T>(val: T | null | undefined, message: string): T {
  if (val === null || val === undefined) {
    assert.fail(message);
  }
  return val;
}

export function requireString(val: unknown, message: string): string {
  if (typeof val !== 'string' || val.length === 0) {
    assert.fail(`${message} (got ${typeof val}: ${JSON.stringify(val)})`);
  }
  return val;
}

export function requireModelKey(sc: Record<string, unknown>, strictFlat = false): string {
  const flatKey =
    typeof sc.modelKey === 'string' && sc.modelKey.length > 0 ? sc.modelKey : undefined;
  const raw = strictFlat ? sc.modelKey : (flatKey ?? getTimelineObject(sc)?.modelKey);
  return requireString(
    raw,
    strictFlat
      ? 'structuredContent.modelKey must be a non-empty string'
      : 'structuredContent.modelKey (or timeline.modelKey) must be a non-empty string',
  );
}

export function requireProjectId(sc: Record<string, unknown>): string {
  return requireString(sc.projectId, 'structuredContent.projectId must be a non-empty string');
}

export function getActiveIterationId(sc: Record<string, unknown>): string | undefined {
  const flat =
    typeof sc.activeIterationId === 'string' && sc.activeIterationId.length > 0
      ? sc.activeIterationId
      : undefined;
  const nested = getTimelineObject(sc)?.activeIterationId;
  return flat ?? (typeof nested === 'string' && nested.length > 0 ? nested : undefined);
}

export function getHasGitHead(sc: Record<string, unknown>): boolean | undefined {
  const flat = typeof sc.hasGitHead === 'boolean' ? sc.hasGitHead : undefined;
  const nested = getTimelineObject(sc)?.hasGitHead;
  return flat ?? (typeof nested === 'boolean' ? nested : undefined);
}

export function requireIterations(
  sc: Record<string, unknown>,
  minCount = 1,
  strictFlat = false,
): IterationSummaryPayload[] {
  const flatIterations = Array.isArray(sc.iterations) ? sc.iterations : undefined;
  const raw = strictFlat ? sc.iterations : (flatIterations ?? getTimelineObject(sc)?.iterations);
  if (!Array.isArray(raw)) {
    assert.fail(
      strictFlat
        ? `Expected flat structuredContent.iterations to be an array (keys=${Object.keys(sc).join(',')})`
        : `Expected structuredContent.iterations (or timeline.iterations) to be an array (keys=${Object.keys(sc).join(',')})`,
    );
  }
  if (raw.length < minCount) {
    assert.fail(`Expected at least ${minCount} iterations, got ${raw.length}`);
  }
  return raw as IterationSummaryPayload[];
}

export function getDiffStats(sc: Record<string, unknown>): ThreeWayDiffStatsPayload {
  const stats = sc.diffStats;
  if (!stats || typeof stats !== 'object') {
    assert.fail(`Expected diffStats object, got ${typeof stats}`);
  }
  return stats as ThreeWayDiffStatsPayload;
}

export function getComputationMode(sc: Record<string, unknown>): DiffComputationMode {
  const stats = (sc.diffStats && typeof sc.diffStats === 'object'
    ? (sc.diffStats as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const mode = stats.computationMode ?? sc.computationMode;
  if (mode !== 'csg3' && mode !== 'overlay') {
    assert.fail(`Expected computationMode 'csg3' | 'overlay', got ${String(mode)}`);
  }
  return mode;
}

export function getFallbackReason(sc: Record<string, unknown>): string | undefined {
  const stats = (sc.diffStats && typeof sc.diffStats === 'object'
    ? (sc.diffStats as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const reason = stats.fallbackReason ?? sc.fallbackReason;
  return typeof reason === 'string' ? reason : undefined;
}

export function findGitHeadIterationId(iterations: readonly IterationSummaryPayload[]): string {
  const found = iterations.find(
    (it) => it.trigger === 'git_head' || it.id === 'HEAD' || it.label === 'HEAD',
  );
  return found ? found.id : 'HEAD';
}

export function assertApprox(
  actual: number | undefined,
  expected: number,
  tolerance: number,
  label: string,
): void {
  if (typeof actual !== 'number' || !Number.isFinite(actual)) {
    assert.fail(`${label}: expected finite number, got ${String(actual)}`);
  }
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${String(actual)}`,
  );
}

// ---------------------------------------------------------------------------
// Live-Verified OpenSCAD Fixture Library (OpenSCAD 2026.11-RC1 WASM)
// ---------------------------------------------------------------------------

export const BOX_BASE = 'cube([20, 20, 10]);\n';

export const BOX_BOSS_HOLE = [
  'difference() {',
  '  union() {',
  '    cube([20, 20, 10]);',
  '    translate([0, 0, 10]) cube([8, 8, 6]);',
  '  }',
  '  translate([12, 8, -1]) cube([4, 4, 12]);',
  '}',
  '',
].join('\n');

export const CAVITY_SOLID = 'cube([20, 20, 20], center=true);\n';

export const CAVITY_HOLLOW = [
  'difference() {',
  '  cube([20, 20, 20], center=true);',
  '  cube([10, 10, 10], center=true);',
  '}',
  '',
].join('\n');

export const ADD_SMALL = 'cube([10, 10, 10]);\n';
export const ADD_BIG = 'cube([20, 10, 10]);\n';
export const DISJOINT_B = 'translate([50, 0, 0]) cube([10, 10, 10]);\n';

export const OPEN_NON_MANIFOLD = [
  'polyhedron(',
  '  points=[[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]],',
  '  faces=[[0,1,2,3],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0]]',
  ');',
  '',
].join('\n');

export const BRACKET_2D_V1 = 'square([20, 10]);\n';

export const BRACKET_2D_V2 = [
  'difference() {',
  '  union() {',
  '    square([20, 10]);',
  '    translate([20, 0]) square([8, 6]);',
  '  }',
  '  translate([6, 5]) circle(r=2.5, $fn=16);',
  '}',
  '',
].join('\n');

export function paramBox(width: number, height: number): string {
  return [
    '/* [Dimensions] */',
    `width = ${width}; // [10:1:80]`,
    `height = ${height}; // [5:1:50]`,
    'cube([width, 15, height]);',
    '',
  ].join('\n');
}

export const SYNTAX_ERR = 'cube([20, 20, 10]\n';

export function fastIter(index: number): string {
  return `cube([${10 + index}, 10, 10]);\n`;
}

export const HIGH_POLY_SPHERE = 'sphere(r=20, $fn=200);\n';

export const DENSE_DIFF_A = 'sphere(r=20, $fn=120);\n';
export const DENSE_DIFF_B = 'translate([12, 0, 0]) sphere(r=20, $fn=120);\n';

export const HEAVY_CSG = 'sphere(r=20, $fn=150);\n';
export const HEAVY_CSG_B = 'translate([8, 0, 0]) sphere(r=20, $fn=150);\n';

export function makeSpatialPin(overrides: Partial<SpatialPinPayload> & { number: number; note: string }): SpatialPinPayload {
  return {
    uid: overrides.uid ?? `pin_${overrides.number}`,
    number: overrides.number,
    point: overrides.point ?? [10, 10, 10],
    normal: overrides.normal ?? [0, 0, 1],
    faceLabel: overrides.faceLabel ?? '+Z top',
    boundsOffsets:
      overrides.boundsOffsets !== undefined
        ? overrides.boundsOffsets
        : {
            fromMinX: 10,
            fromMaxX: 10,
            fromMinY: 10,
            fromMaxY: 10,
            fromMinZ: 10,
            fromMaxZ: 0,
          },
    note: overrides.note,
    priorTurn: overrides.priorTurn ?? false,
    ...(overrides.iterationId !== undefined ? { iterationId: overrides.iterationId } : {}),
    ...(overrides.iterationIndex !== undefined ? { iterationIndex: overrides.iterationIndex } : {}),
    ...(overrides.iterationLabel !== undefined ? { iterationLabel: overrides.iterationLabel } : {}),
    ...(overrides.diffRangeLabel !== undefined ? { diffRangeLabel: overrides.diffRangeLabel } : {}),
    ...(overrides.diffRole !== undefined ? { diffRole: overrides.diffRole } : {}),
  };
}
