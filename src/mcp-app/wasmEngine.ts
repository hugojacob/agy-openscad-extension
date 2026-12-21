// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { LogEntry, RenderBackend, WorkspaceFilePayload } from '../shared/protocol.ts';
import type {
  BundledFontData,
  WasmOutputSpec,
  WasmWorkerInitData,
  WasmWorkerJob,
  WasmWorkerOutboundMessage,
} from './wasmWorkerTypes.ts';

export const DEFAULT_RENDER_TIMEOUT_MS = 30_000;
export const DEFAULT_CACHE_MAX_ENTRIES = 32;
export const DEFAULT_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB

export type CustomizerOverrideValue = number | boolean | string | number[];

export interface WasmRenderRequest {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  args: string[];
  overrides?: Record<string, CustomizerOverrideValue>;
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  libraryFiles?: WorkspaceFilePayload[];
  preRunEnv?: Record<string, string>;
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
  bypassCache?: boolean;
}

export interface WasmRenderResponse {
  ok: boolean;
  exitCode: number;
  data?: Uint8Array;
  outputs: Record<string, Uint8Array>;
  summaryJson?: string;
  logs: LogEntry[];
  rawOutput: string[];
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  cacheHit: boolean;
  depsSha256: string;
  cacheKey: string;
}

interface CachedRenderValue {
  exitCode: number;
  outputs: Record<string, Uint8Array>;
  primaryOutputPath?: string;
  summaryJson?: string;
  logs: LogEntry[];
  rawOutput: string[];
  byteSize: number;
}

function hashUpdateField(hash: ReturnType<typeof createHash>, label: string, value: string): void {
  hash.update(label);
  hash.update('\0');
  hash.update(String(Buffer.byteLength(value, 'utf8')));
  hash.update(':');
  hash.update(value);
  hash.update('\0');
}

function canonicalizeArgsForHash(args: string[]): string[] {
  const defineArgs: string[] = [];
  const otherArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '-D' && i + 1 < args.length) {
      defineArgs.push(args[i + 1]);
      i++;
    } else if (token.startsWith('-D') && token.length > 2) {
      defineArgs.push(token.slice(2));
    } else {
      otherArgs.push(token);
    }
  }
  defineArgs.sort();
  return [...otherArgs, ...defineArgs.map((d) => `-D=${d}`)];
}

export function computeDepsSha256(params: {
  entryFile: string;
  files: WorkspaceFilePayload[];
  libraryFiles?: WorkspaceFilePayload[];
  overrides?: Record<string, CustomizerOverrideValue>;
}): string {
  const hash = createHash('sha256');
  hashUpdateField(hash, 'entry', params.entryFile);

  const sortedFiles = [...params.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sortedFiles) {
    hashUpdateField(hash, 'file.path', f.path);
    hashUpdateField(hash, 'file.enc', f.encoding);
    hashUpdateField(hash, 'file.content', f.content);
  }

  if (params.libraryFiles && params.libraryFiles.length > 0) {
    const sortedLibs = [...params.libraryFiles].sort((a, b) => a.path.localeCompare(b.path));
    for (const f of sortedLibs) {
      hashUpdateField(hash, 'lib.path', f.path);
      hashUpdateField(hash, 'lib.enc', f.encoding);
      hashUpdateField(hash, 'lib.content', f.content);
    }
  }

  if (params.overrides) {
    const sortedKeys = Object.keys(params.overrides).sort();
    for (const k of sortedKeys) {
      hashUpdateField(hash, 'override.k', k);
      hashUpdateField(hash, 'override.v', JSON.stringify(params.overrides[k]));
    }
  }

  return hash.digest('hex');
}

export function computeFontsSignature(fonts: BundledFontData[]): string {
  const hash = createHash('sha256');
  const sorted = [...fonts].sort((a, b) => a.name.localeCompare(b.name));
  for (const font of sorted) {
    hashUpdateField(hash, 'font.name', font.name);
    hash.update(font.bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeRenderCacheKey(params: {
  wasmVersion: string;
  fontsSignature: string;
  depsSha256: string;
  backend: RenderBackend;
  args: string[];
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  preRunEnv?: Record<string, string>;
}): string {
  const hash = createHash('sha256');
  hashUpdateField(hash, 'wasmVersion', params.wasmVersion);
  hashUpdateField(hash, 'fontsSig', params.fontsSignature);
  hashUpdateField(hash, 'deps', params.depsSha256);
  hashUpdateField(hash, 'backend', params.backend);

  for (const arg of canonicalizeArgsForHash(params.args)) {
    hashUpdateField(hash, 'arg', arg);
  }

  for (const out of params.outputs) {
    hashUpdateField(hash, 'out.path', out.path);
    hashUpdateField(hash, 'out.fmt', out.exportFormat ?? '');
  }

  hashUpdateField(hash, 'summary', params.includeSummary ? '1' : '0');

  if (params.preRunEnv) {
    for (const k of Object.keys(params.preRunEnv).sort()) {
      hashUpdateField(hash, 'env.k', k);
      hashUpdateField(hash, 'env.v', params.preRunEnv[k]);
    }
  }

  return hash.digest('hex');
}

function estimateCachedRenderBytes(entry: Omit<CachedRenderValue, 'byteSize'>): number {
  let bytes = 0;
  for (const [k, v] of Object.entries(entry.outputs)) {
    bytes += Buffer.byteLength(k, 'utf8') + v.byteLength;
  }
  if (entry.summaryJson) {
    bytes += Buffer.byteLength(entry.summaryJson, 'utf8');
  }
  for (const line of entry.rawOutput) {
    bytes += Buffer.byteLength(line, 'utf8');
  }
  for (const log of entry.logs) {
    bytes += Buffer.byteLength(log.message, 'utf8') + 32;
  }
  return Math.max(bytes, 64);
}

function cloneOutputMap(outputs: Record<string, Uint8Array>): Record<string, Uint8Array> {
  const cloned: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(outputs)) {
    cloned[k] = Uint8Array.from(v);
  }
  return cloned;
}

export class RenderLruCache {
  private readonly entries = new Map<string, CachedRenderValue>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private currentBytes = 0;

  constructor(maxEntries = DEFAULT_CACHE_MAX_ENTRIES, maxBytes = DEFAULT_CACHE_MAX_BYTES) {
    this.maxEntries = Math.max(1, maxEntries);
    this.maxBytes = Math.max(1024, maxBytes);
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  get(
    key: string,
    depsSha256: string
  ): WasmRenderResponse | undefined {
    const existing = this.entries.get(key);
    if (!existing) {
      return undefined;
    }
    // Promote to MRU tail
    this.entries.delete(key);
    this.entries.set(key, existing);

    const outputs = cloneOutputMap(existing.outputs);
    const data = existing.primaryOutputPath ? outputs[existing.primaryOutputPath] : undefined;
    return {
      ok: true,
      exitCode: existing.exitCode,
      data,
      outputs,
      summaryJson: existing.summaryJson,
      logs: existing.logs.map((l) => ({ ...l })),
      rawOutput: [...existing.rawOutput],
      cacheHit: true,
      depsSha256,
      cacheKey: key,
    };
  }

  set(
    key: string,
    value: {
      exitCode: number;
      outputs: Record<string, Uint8Array>;
      primaryOutputPath?: string;
      summaryJson?: string;
      logs: LogEntry[];
      rawOutput: string[];
    }
  ): boolean {
    const storedOutputs = cloneOutputMap(value.outputs);
    const payload: Omit<CachedRenderValue, 'byteSize'> = {
      exitCode: value.exitCode,
      outputs: storedOutputs,
      primaryOutputPath: value.primaryOutputPath,
      summaryJson: value.summaryJson,
      logs: value.logs.map((l) => ({ ...l })),
      rawOutput: [...value.rawOutput],
    };
    const byteSize = estimateCachedRenderBytes(payload);
    if (byteSize > this.maxBytes) {
      return false;
    }

    const prev = this.entries.get(key);
    if (prev) {
      this.currentBytes -= prev.byteSize;
      this.entries.delete(key);
    }

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.currentBytes + byteSize > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.currentBytes -= oldest.byteSize;
    }

    this.entries.set(key, { ...payload, byteSize });
    this.currentBytes += byteSize;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

export function resolveDefaultRenderTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OPENSCAD_RENDER_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_RENDER_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 50) {
    return DEFAULT_RENDER_TIMEOUT_MS;
  }
  return Math.min(parsed, 600_000);
}

interface PendingJob {
  jobId: number;
  request: WasmRenderRequest;
  depsSha256: string;
  cacheKey: string;
  timeoutMs: number;
  resolve: (res: WasmRenderResponse) => void;
  worker?: Worker;
  timer?: ReturnType<typeof setTimeout>;
  cleanupListeners?: () => void;
  settled: boolean;
}

export interface WasmWorkerPoolOptions {
  wasmDir: string;
  workerScriptPath: string;
  fonts: BundledFontData[];
  fontsConfXml: string;
  defaultTimeoutMs?: number;
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
}

export class WasmWorkerPool {
  private readonly options: WasmWorkerPoolOptions;
  private readonly cache: RenderLruCache;
  private readonly fontsSignature: string;
  private readonly liveWorkers = new Set<Worker>();
  private readonly queue: PendingJob[] = [];

  private compiledModule: WebAssembly.Module | null = null;
  private wasmVersion = '';
  private jsPath = '';
  private wasmPath = '';
  private compilePromise: Promise<void> | null = null;

  private idleWorker: Worker | null = null;
  private activeJob: PendingJob | null = null;
  private nextJobId = 0;
  private disposed = false;

  constructor(options: WasmWorkerPoolOptions) {
    this.options = options;
    this.cache = new RenderLruCache(options.cacheMaxEntries, options.cacheMaxBytes);
    this.fontsSignature = computeFontsSignature(options.fonts);
  }

  get cacheStats(): { entries: number; bytes: number } {
    return { entries: this.cache.size, bytes: this.cache.totalBytes };
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async ensureCompiled(): Promise<void> {
    if (this.compiledModule) {
      return;
    }
    if (this.compilePromise) {
      return this.compilePromise;
    }
    this.compilePromise = (async () => {
      try {
        const jsPath = join(this.options.wasmDir, 'openscad.js');
        const wasmPath = join(this.options.wasmDir, 'openscad.wasm');
        if (!existsSync(jsPath) || !existsSync(wasmPath)) {
          throw new Error(
            `OpenSCAD WebAssembly files not found in ${this.options.wasmDir}. ` +
              `Run "npm run fetch-wasm && npm run build:plugin" to bundle OpenSCAD-2026.11-RC1 WebAssembly.`
          );
        }
        if (!existsSync(this.options.workerScriptPath)) {
          throw new Error(
            `OpenSCAD WASM worker script not found at ${this.options.workerScriptPath}. ` +
              `Run "npm run build:plugin" to generate wasm-worker.mjs.`
          );
        }

        const wasmBytes = readFileSync(wasmPath);
        this.wasmVersion = createHash('sha256').update(wasmBytes).digest('hex').slice(0, 16);
        this.compiledModule = await WebAssembly.compile(wasmBytes);
        this.jsPath = jsPath;
        this.wasmPath = wasmPath;
      } finally {
        this.compilePromise = null;
      }
    })();
    return this.compilePromise;
  }

  private spawnWorker(): Worker {
    if (!this.compiledModule) {
      throw new Error('Cannot spawn WASM worker before module compilation.');
    }
    const initData: WasmWorkerInitData = {
      compiledWasmModule: this.compiledModule,
      jsPath: this.jsPath,
      wasmPath: this.wasmPath,
      fonts: this.options.fonts,
      fontsConfXml: this.options.fontsConfXml,
    };
    const worker = new Worker(this.options.workerScriptPath, {
      workerData: initData,
      execArgv: [],
    });
    this.liveWorkers.add(worker);
    worker.on('exit', () => {
      this.liveWorkers.delete(worker);
      if (this.idleWorker === worker) {
        this.idleWorker = null;
      }
    });
    worker.on('error', () => {
      // Handled per active job; prevent unhandled error event on idle worker
      if (this.idleWorker === worker) {
        this.idleWorker = null;
      }
    });
    return worker;
  }

  private prewarmStandbyWorker(): void {
    if (this.disposed || this.idleWorker || !this.compiledModule) {
      return;
    }
    try {
      const standby = this.spawnWorker();
      // Unref idle standby so it never blocks graceful Node process exit
      standby.unref();
      this.idleWorker = standby;
    } catch {
      // Ignore prewarm failures; next render will surface any real error
    }
  }

  private takeWorker(): Worker {
    if (this.idleWorker) {
      const w = this.idleWorker;
      this.idleWorker = null;
      w.ref();
      return w;
    }
    return this.spawnWorker();
  }

  private releaseWorker(worker: Worker): void {
    worker.removeAllListeners('message');
    if (this.disposed) {
      void worker.terminate();
      return;
    }
    if (!this.idleWorker && this.liveWorkers.has(worker)) {
      worker.unref();
      this.idleWorker = worker;
    } else {
      void worker.terminate();
    }
  }

  private settleJob(job: PendingJob, res: WasmRenderResponse): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.resolve(res);
  }

  private makeAbortedResponse(
    job: PendingJob,
    reason: { timedOut?: boolean; cancelled?: boolean; superseded?: boolean; error: string }
  ): WasmRenderResponse {
    return {
      ok: false,
      exitCode: 1,
      outputs: {},
      logs: [
        {
          severity: reason.cancelled ? 'info' : 'error',
          message: reason.error,
        },
      ],
      rawOutput: [],
      error: reason.error,
      timedOut: reason.timedOut,
      cancelled: reason.cancelled,
      superseded: reason.superseded,
      cacheHit: false,
      depsSha256: job.depsSha256,
      cacheKey: job.cacheKey,
    };
  }

  private terminateActiveJob(reason: {
    timedOut?: boolean;
    cancelled?: boolean;
    superseded?: boolean;
    error: string;
  }): void {
    const job = this.activeJob;
    if (!job) return;
    this.activeJob = null;

    job.cleanupListeners?.();
    job.cleanupListeners = undefined;
    const worker = job.worker;
    job.worker = undefined;
    if (worker) {
      void worker.terminate();
    }

    this.settleJob(job, this.makeAbortedResponse(job, reason));

    if (!this.disposed) {
      if (this.queue.length > 0) {
        this.pumpQueue();
      } else {
        this.prewarmStandbyWorker();
      }
    }
  }

  private pumpQueue(): void {
    if (this.disposed || this.activeJob || this.queue.length === 0) {
      return;
    }

    const job = this.queue.shift()!;
    if (job.settled) {
      this.pumpQueue();
      return;
    }

    // Re-check cache right before execution in case an earlier queued job populated it
    if (!job.request.bypassCache) {
      const cached = this.cache.get(job.cacheKey, job.depsSha256);
      if (cached) {
        this.settleJob(job, cached);
        this.pumpQueue();
        return;
      }
    }

    let worker: Worker;
    try {
      worker = this.takeWorker();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.settleJob(job, this.makeAbortedResponse(job, { error: msg }));
      this.pumpQueue();
      return;
    }

    this.activeJob = job;
    job.worker = worker;

    const onMessage = (msg: WasmWorkerOutboundMessage): void => {
      if (this.activeJob !== job) return;
      if (msg.type === 'ready') return;
      if (msg.type === 'init-error') {
        cleanupListeners();
        job.cleanupListeners = undefined;
        this.activeJob = null;
        job.worker = undefined;
        void worker.terminate();
        this.settleJob(job, this.makeAbortedResponse(job, { error: msg.error }));
        this.pumpQueue();
        return;
      }
      if (msg.type !== 'result' || msg.jobId !== job.jobId) return;

      cleanupListeners();
      job.cleanupListeners = undefined;
      this.activeJob = null;
      job.worker = undefined;
      this.releaseWorker(worker);

      const primaryPath = job.request.outputs[0]?.path;
      const response: WasmRenderResponse = {
        ok: msg.ok,
        exitCode: msg.exitCode,
        data: msg.data,
        outputs: msg.outputs,
        summaryJson: msg.summaryJson,
        logs: msg.logs,
        rawOutput: msg.rawOutput,
        error: msg.error,
        cacheHit: false,
        depsSha256: job.depsSha256,
        cacheKey: job.cacheKey,
      };

      if (msg.ok && !job.request.bypassCache) {
        this.cache.set(job.cacheKey, {
          exitCode: msg.exitCode,
          outputs: msg.outputs,
          primaryOutputPath: primaryPath,
          summaryJson: msg.summaryJson,
          logs: msg.logs,
          rawOutput: msg.rawOutput,
        });
      }

      this.settleJob(job, response);
      this.pumpQueue();
    };

    const onError = (err: Error): void => {
      if (this.activeJob !== job) return;
      cleanupListeners();
      job.cleanupListeners = undefined;
      this.activeJob = null;
      job.worker = undefined;
      void worker.terminate();
      this.settleJob(
        job,
        this.makeAbortedResponse(job, {
          error: `OpenSCAD WASM worker crashed: ${err.message}`,
        })
      );
      this.prewarmStandbyWorker();
      this.pumpQueue();
    };

    const onExit = (code: number): void => {
      if (this.activeJob !== job) return;
      cleanupListeners();
      job.cleanupListeners = undefined;
      this.activeJob = null;
      job.worker = undefined;
      this.settleJob(
        job,
        this.makeAbortedResponse(job, {
          error: `OpenSCAD WASM worker exited unexpectedly (code ${code}).`,
        })
      );
      this.prewarmStandbyWorker();
      this.pumpQueue();
    };

    const cleanupListeners = (): void => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    job.cleanupListeners = cleanupListeners;

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    job.timer = setTimeout(() => {
      if (this.activeJob !== job) return;
      this.terminateActiveJob({
        timedOut: true,
        error: `OpenSCAD render timed out after ${job.timeoutMs} ms. Simplify geometry, lower $fn, or increase OPENSCAD_RENDER_TIMEOUT_MS.`,
      });
    }, job.timeoutMs);

    const payload: WasmWorkerJob = {
      jobId: job.jobId,
      files: job.request.files,
      entryFile: job.request.entryFile,
      args: job.request.args,
      outputs: job.request.outputs,
      includeSummary: job.request.includeSummary,
      libraryFiles: job.request.libraryFiles,
      preRunEnv: job.request.preRunEnv,
    };
    worker.postMessage(payload);
  }

  async render(request: WasmRenderRequest): Promise<WasmRenderResponse> {
    if (this.disposed) {
      throw new Error('WasmWorkerPool has been disposed.');
    }

    await this.ensureCompiled();
    if (this.disposed) {
      throw new Error('WasmWorkerPool has been disposed.');
    }

    const outputs =
      request.outputs.length > 0 ? request.outputs : [{ path: '/out/model.off', exportFormat: 'off' }];
    const normalizedReq: WasmRenderRequest = { ...request, outputs };

    const depsSha256 = computeDepsSha256({
      entryFile: normalizedReq.entryFile,
      files: normalizedReq.files,
      libraryFiles: normalizedReq.libraryFiles,
      overrides: normalizedReq.overrides,
    });
    const cacheKey = computeRenderCacheKey({
      wasmVersion: this.wasmVersion,
      fontsSignature: this.fontsSignature,
      depsSha256,
      backend: normalizedReq.backend,
      args: normalizedReq.args,
      outputs,
      includeSummary: normalizedReq.includeSummary,
      preRunEnv: normalizedReq.preRunEnv,
    });

    if (!normalizedReq.bypassCache) {
      const hit = this.cache.get(cacheKey, depsSha256);
      if (hit) {
        // Still supersede any stale older in-flight render for the same supersedeKey
        if (normalizedReq.supersedeKey) {
          this.cancelMatching(
            (j) => j.request.supersedeKey === normalizedReq.supersedeKey,
            {
              cancelled: true,
              superseded: true,
              error: 'Render superseded by a newer request.',
            }
          );
        }
        return hit;
      }
    }

    if (normalizedReq.supersedeKey) {
      this.cancelMatching(
        (j) => j.request.supersedeKey === normalizedReq.supersedeKey,
        {
          cancelled: true,
          superseded: true,
          error: 'Render superseded by a newer request.',
        }
      );
    }

    const defaultTimeout = this.options.defaultTimeoutMs ?? resolveDefaultRenderTimeoutMs();
    const timeoutMs =
      typeof normalizedReq.timeoutMs === 'number' &&
      Number.isFinite(normalizedReq.timeoutMs) &&
      normalizedReq.timeoutMs >= 50
        ? Math.min(Math.round(normalizedReq.timeoutMs), 600_000)
        : defaultTimeout;

    return await new Promise<WasmRenderResponse>((resolveJob) => {
      const pending: PendingJob = {
        jobId: ++this.nextJobId,
        request: normalizedReq,
        depsSha256,
        cacheKey,
        timeoutMs,
        resolve: resolveJob,
        settled: false,
      };
      this.queue.push(pending);
      this.pumpQueue();
    });
  }

  private cancelMatching(
    predicate: (job: PendingJob) => boolean,
    reason: { cancelled?: boolean; superseded?: boolean; error: string }
  ): number {
    let count = 0;

    // Cancel matching queued jobs first
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const queued = this.queue[i];
      if (predicate(queued)) {
        this.queue.splice(i, 1);
        this.settleJob(queued, this.makeAbortedResponse(queued, reason));
        count++;
      }
    }

    // Preempt active job if it matches
    if (this.activeJob && predicate(this.activeJob)) {
      count++;
      this.terminateActiveJob(reason);
    }

    return count;
  }

  cancel(requestKey?: string): number {
    const reason = { cancelled: true, error: 'OpenSCAD render cancelled.' };
    if (requestKey) {
      return this.cancelMatching(
        (j) => j.request.requestKey === requestKey || j.request.supersedeKey === requestKey,
        reason
      );
    }
    // No specific key -> cancel active job (and queued jobs if none active)
    if (this.activeJob) {
      this.terminateActiveJob(reason);
      return 1;
    }
    return 0;
  }

  cancelByRpcId(rpcRequestId: string | number): number {
    return this.cancelMatching((j) => j.request.rpcRequestId === rpcRequestId, {
      cancelled: true,
      error: 'OpenSCAD render cancelled by host notification.',
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const reason = { cancelled: true, error: 'OpenSCAD WASM worker pool shutting down.' };
    while (this.queue.length > 0) {
      const queued = this.queue.shift()!;
      this.settleJob(queued, this.makeAbortedResponse(queued, reason));
    }
    if (this.activeJob) {
      const active = this.activeJob;
      this.activeJob = null;
      active.worker = undefined;
      this.settleJob(active, this.makeAbortedResponse(active, reason));
    }

    this.idleWorker = null;
    const workersToKill = Array.from(this.liveWorkers);
    this.liveWorkers.clear();
    await Promise.all(
      workersToKill.map((w) =>
        w.terminate().catch(() => {
          // Ignore terminate race on already-exited worker
        })
      )
    );
  }
}

export function resolveWorkerScriptPath(serverDir: string, pluginRoot: string): string {
  const candidates = [
    join(serverDir, 'wasm-worker.mjs'),
    join(pluginRoot, 'scripts', 'wasm-worker.mjs'),
    resolve(dirname(serverDir), 'scripts', 'wasm-worker.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(serverDir, 'wasm-worker.mjs');
}
