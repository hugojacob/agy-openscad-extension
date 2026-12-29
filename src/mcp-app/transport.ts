// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { Readable, Writable } from 'node:stream';

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const JSONRPC_SERVER_NOT_INITIALIZED = -32002;

export const MAX_JSONRPC_LINE_BYTES = 8 * 1024 * 1024; // 8 MiB hard per-line ceiling
export const MAX_JSONRPC_BATCH_SIZE = 32;
export const DEFAULT_MAX_QUEUED_WRITES = 256;
export const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024; // 32 MiB outbound queue ceiling

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcParseOutcome =
  | { kind: 'empty' }
  | { kind: 'request'; request: JsonRpcRequest }
  | {
      kind: 'error';
      id: string | number | null;
      code: number;
      message: string;
      suppressReply?: boolean;
    };

export type JsonRpcFrameOutcome =
  | JsonRpcParseOutcome
  | { kind: 'batch'; items: JsonRpcParseOutcome[] };

export interface JsonRpcReplySink {
  send(msg: Record<string, unknown>): boolean;
  sendNotification(method: string, params: Record<string, unknown>): boolean;
  sendError(id: string | number | null, code: number, message: string, data?: unknown): boolean;
  sendToolError(id: string | number, message: string): boolean;
}

export interface JsonRpcTransportStats {
  inFlight: number;
  concurrencyLimit: number;
  queuedWrites: number;
  queuedResponses: number;
  queuedNotifications: number;
  queuedBytes: number;
  droppedWrites: number;
  droppedResponses: number;
  backpressureActive: boolean;
  isClosed: boolean;
  hadEpipe: boolean;
}

export interface JsonRpcTransportOptions {
  output?: Writable;
  maxConcurrent?: number;
  maxQueuedWrites?: number;
  maxReservedResponseWrites?: number;
  maxQueuedBytes?: number;
  onBackpressureChange?: (paused: boolean) => void;
  onDrop?: (info: {
    kind: 'response' | 'notification';
    queuedWrites: number;
    queuedBytes: number;
  }) => void;
}

export interface BoundedLineReaderOptions {
  maxLineBytes?: number;
  onLine: (line: string) => void;
  onOversizedLine: (byteLength: number, maxLineBytes: number) => void;
  onClose?: () => void;
}

export interface BoundedLineReader {
  pause(): void;
  resume(): void;
  close(): void;
}

/**
 * Memory-bounded newline-delimited reader for stdio JSON-RPC frames.
 * Discards oversized lines without buffering unbounded payloads into V8 heap
 * and supports clean pause/resume inbound backpressure, including draining
 * buffered frames when EOF/close arrives while paused.
 */
export function createBoundedLineReader(
  input: Readable,
  options: BoundedLineReaderOptions
): BoundedLineReader {
  const maxLineBytes = Math.max(256, Math.floor(options.maxLineBytes ?? MAX_JSONRPC_LINE_BYTES));
  const maxPendingBytes = maxLineBytes * 2;
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let skippingOversized = false;
  let oversizedBytes = 0;
  let closed = false;
  let paused = false;
  let endSeen = false;
  const pendingBuffers: Buffer[] = [];
  let pendingBufferBytes = 0;

  const pushPendingBuffer = (buf: Buffer, front: boolean): void => {
    if (buf.length === 0) return;
    if (pendingBufferBytes + buf.length > maxPendingBytes) {
      const lastNlIdx = buf.lastIndexOf(0x0a);
      if (lastNlIdx !== -1) {
        const trailing = buf.subarray(lastNlIdx);
        // Only drop what exceeds the pending buffer ceiling; retain bounded trailing newline+partial frame
        const droppedBytes =
          (skippingOversized ? oversizedBytes : bufferedBytes) +
          pendingBufferBytes +
          lastNlIdx;
        oversizedBytes = droppedBytes;
        skippingOversized = true;
        chunks = [];
        bufferedBytes = 0;
        pendingBuffers.length = 0;
        pendingBufferBytes = 0;
        if (trailing.length <= maxPendingBytes) {
          pendingBuffers.push(trailing);
          pendingBufferBytes = trailing.length;
        } else {
          const nlMarker = Buffer.from([0x0a]);
          pendingBuffers.push(nlMarker);
          pendingBufferBytes = 1;
        }
      } else {
        oversizedBytes =
          (skippingOversized ? oversizedBytes : bufferedBytes) + pendingBufferBytes + buf.length;
        skippingOversized = true;
        chunks = [];
        bufferedBytes = 0;
        pendingBuffers.length = 0;
        pendingBufferBytes = 0;
      }
      return;
    }
    if (front) {
      pendingBuffers.unshift(buf);
    } else {
      pendingBuffers.push(buf);
    }
    pendingBufferBytes += buf.length;
  };

  const flushLine = (): void => {
    if (skippingOversized) {
      const total = oversizedBytes;
      skippingOversized = false;
      oversizedBytes = 0;
      chunks = [];
      bufferedBytes = 0;
      options.onOversizedLine(total, maxLineBytes);
      return;
    }
    const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
    chunks = [];
    bufferedBytes = 0;
    const raw = lineBuf.toString('utf8');
    const trimmedCr = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    options.onLine(trimmedCr);
  };

  const finishEnd = (): void => {
    if (closed) return;
    if (skippingOversized || bufferedBytes > 0) {
      flushLine();
    }
    closed = true;
    options.onClose?.();
  };

  const processChunk = (buf: Buffer): void => {
    let offset = 0;

    while (offset < buf.length && !closed) {
      if (paused) {
        pushPendingBuffer(Buffer.from(buf.subarray(offset)), true);
        return;
      }
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const slice = buf.subarray(offset);
        if (skippingOversized) {
          oversizedBytes += slice.length;
        } else if (bufferedBytes + slice.length > maxLineBytes) {
          skippingOversized = true;
          oversizedBytes = bufferedBytes + slice.length;
          chunks = [];
          bufferedBytes = 0;
        } else if (slice.length > 0) {
          chunks.push(Buffer.from(slice));
          bufferedBytes += slice.length;
        }
        return;
      }

      const slice = buf.subarray(offset, nlIdx);
      if (skippingOversized) {
        oversizedBytes += slice.length;
      } else if (bufferedBytes + slice.length > maxLineBytes) {
        skippingOversized = true;
        oversizedBytes = bufferedBytes + slice.length;
        chunks = [];
        bufferedBytes = 0;
      } else if (slice.length > 0) {
        chunks.push(Buffer.from(slice));
        bufferedBytes += slice.length;
      }
      offset = nlIdx + 1;
      flushLine();
    }
  };

  const onData = (rawChunk: Buffer | string): void => {
    if (closed) return;
    const buf = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
    if (paused) {
      pushPendingBuffer(Buffer.from(buf), false);
      return;
    }
    processChunk(buf);
  };

  const onEnd = (): void => {
    if (closed) return;
    if (paused || pendingBuffers.length > 0) {
      endSeen = true;
      return;
    }
    finishEnd();
  };

  const onClose = (): void => {
    if (closed) return;
    if (paused || pendingBuffers.length > 0) {
      endSeen = true;
      return;
    }
    finishEnd();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onClose);

  return {
    pause: () => {
      if (!closed) {
        paused = true;
        input.pause();
      }
    },
    resume: () => {
      if (closed) return;
      paused = false;
      while (!paused && !closed && pendingBuffers.length > 0) {
        const nextBuf = pendingBuffers.shift()!;
        pendingBufferBytes = Math.max(0, pendingBufferBytes - nextBuf.length);
        processChunk(nextBuf);
      }
      if (!paused && !closed) {
        if (endSeen) {
          endSeen = false;
          finishEnd();
        } else {
          input.resume();
        }
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      paused = false;
      pendingBuffers.length = 0;
      pendingBufferBytes = 0;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onClose);
      chunks = [];
      bufferedBytes = 0;
    },
  };
}

export function parseJsonRpcObject(parsed: unknown): JsonRpcParseOutcome {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: payload must be a JSON object',
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawId = record.id;
  const responseId: string | number | null =
    typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;

  if (record.jsonrpc !== '2.0') {
    return {
      kind: 'error',
      id: responseId,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: "jsonrpc" must be "2.0"',
    };
  }

  if (typeof record.method !== 'string' || record.method.trim().length === 0) {
    return {
      kind: 'error',
      id: responseId,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: "method" must be a non-empty string',
    };
  }

  if (
    record.id !== undefined &&
    typeof record.id !== 'string' &&
    typeof record.id !== 'number'
  ) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: "id" must be a string or number (omit "id" for notifications)',
    };
  }

  if (
    record.params !== undefined &&
    (typeof record.params !== 'object' || record.params === null || Array.isArray(record.params))
  ) {
    return {
      kind: 'error',
      id: responseId,
      code: JSONRPC_INVALID_PARAMS,
      message: 'Invalid params: "params" must be an object',
      ...(record.id === undefined ? { suppressReply: true } : {}),
    };
  }

  return {
    kind: 'request',
    request: {
      jsonrpc: '2.0',
      ...(record.id !== undefined ? { id: record.id as string | number } : {}),
      method: record.method,
      ...(record.params !== undefined ? { params: record.params as Record<string, unknown> } : {}),
    },
  };
}

/**
 * Strictly parses a single newline-delimited JSON-RPC 2.0 message line (non-batch).
 * Returns -32700 for malformed JSON and -32600 when jsonrpc !== '2.0' or method is missing/non-string.
 */
export function parseJsonRpcLine(rawLine: string): JsonRpcParseOutcome {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { kind: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_PARSE_ERROR,
      message: 'Parse error: invalid JSON',
    };
  }

  return parseJsonRpcObject(parsed);
}

/**
 * Parses a JSON-RPC 2.0 line with protocol-version-aware batch array support.
 * MCP 2025-03-26 / 2024-11-05 allow JSON-RPC batch arrays (bounded to maxBatchSize);
 * MCP 2025-06-18 disallows batch arrays and rejects them with -32600.
 */
export function parseJsonRpcFrame(
  rawLine: string,
  options: { allowBatch?: boolean; maxBatchSize?: number } = {}
): JsonRpcFrameOutcome {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { kind: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_PARSE_ERROR,
      message: 'Parse error: invalid JSON',
    };
  }

  if (!Array.isArray(parsed)) {
    return parseJsonRpcObject(parsed);
  }

  if (!options.allowBatch) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: JSON-RPC batch arrays are not supported for this protocol version',
    };
  }

  if (parsed.length === 0) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: batch array must not be empty',
    };
  }

  const maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? MAX_JSONRPC_BATCH_SIZE));
  if (parsed.length > maxBatchSize) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: `Invalid Request: batch size (${parsed.length}) exceeds maximum (${maxBatchSize})`,
    };
  }

  return {
    kind: 'batch',
    items: parsed.map((item) => parseJsonRpcObject(item)),
  };
}

interface QueuedOutboundWrite {
  payload: string;
  bytes: number;
}

/**
 * Stdio JSON-RPC 2.0 transport with EPIPE resilience, separated reserved response queue +
 * bounded notification queue, inbound backpressure signalling, bounded in-flight concurrency
 * tracking, and graceful drain on shutdown.
 */
export class JsonRpcTransport implements JsonRpcReplySink {
  private readonly output: Writable;
  private readonly maxConcurrent: number;
  private readonly maxQueuedWrites: number;
  private readonly maxReservedResponseWrites: number;
  private readonly maxQueuedBytes: number;
  private readonly onBackpressureChange?: (paused: boolean) => void;
  private readonly onDrop?: (info: {
    kind: 'response' | 'notification';
    queuedWrites: number;
    queuedBytes: number;
  }) => void;
  private readonly responseQueue: QueuedOutboundWrite[] = [];
  private readonly notificationQueue: QueuedOutboundWrite[] = [];
  private queuedBytes = 0;
  private queuedResponseBytes = 0;
  private droppedWrites = 0;
  private droppedResponses = 0;
  private readonly inFlight = new Set<Promise<void>>();
  private activeSlots = 0;
  private readonly drainWaiters: Array<() => void> = [];
  private waitingForDrain = false;
  private backpressureActive = false;
  private closed = false;
  private epipeSeen = false;
  private readonly onStreamError: (err: NodeJS.ErrnoException) => void;
  private readonly onStreamDrain: () => void;
  private readonly onStreamClose: () => void;

  constructor(options: JsonRpcTransportOptions = {}) {
    this.output = options.output ?? process.stdout;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 32));
    this.maxQueuedWrites = Math.max(1, Math.floor(options.maxQueuedWrites ?? DEFAULT_MAX_QUEUED_WRITES));
    this.maxReservedResponseWrites = Math.max(
      1,
      Math.floor(options.maxReservedResponseWrites ?? this.maxConcurrent)
    );
    this.maxQueuedBytes = Math.max(1024, Math.floor(options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES));
    this.onBackpressureChange = options.onBackpressureChange;
    this.onDrop = options.onDrop;

    this.onStreamError = (err: NodeJS.ErrnoException) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
        this.epipeSeen = true;
      }
      this.closed = true;
      this.responseQueue.length = 0;
      this.notificationQueue.length = 0;
      this.queuedBytes = 0;
      this.queuedResponseBytes = 0;
      this.waitingForDrain = false;
      this.syncBackpressureState();
      this.notifyDrainWaiters();
    };

    this.onStreamDrain = () => {
      this.waitingForDrain = false;
      this.flushQueue();
    };

    this.onStreamClose = () => {
      this.closed = true;
      this.responseQueue.length = 0;
      this.notificationQueue.length = 0;
      this.queuedBytes = 0;
      this.queuedResponseBytes = 0;
      this.waitingForDrain = false;
      this.syncBackpressureState();
      this.notifyDrainWaiters();
    };

    this.output.on('error', this.onStreamError);
    this.output.on('drain', this.onStreamDrain);
    this.output.on('close', this.onStreamClose);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get hadEpipe(): boolean {
    return this.epipeSeen;
  }

  get inFlightCount(): number {
    return this.activeSlots;
  }

  get queuedWriteCount(): number {
    return this.responseQueue.length + this.notificationQueue.length;
  }

  get queuedWriteBytes(): number {
    return this.queuedBytes;
  }

  get droppedWriteCount(): number {
    return this.droppedWrites;
  }

  get droppedResponseCount(): number {
    return this.droppedResponses;
  }

  get concurrencyLimit(): number {
    return this.maxConcurrent;
  }

  getStats(): JsonRpcTransportStats {
    return {
      inFlight: this.activeSlots,
      concurrencyLimit: this.maxConcurrent,
      queuedWrites: this.queuedWriteCount,
      queuedResponses: this.responseQueue.length,
      queuedNotifications: this.notificationQueue.length,
      queuedBytes: this.queuedBytes,
      droppedWrites: this.droppedWrites,
      droppedResponses: this.droppedResponses,
      backpressureActive: this.backpressureActive,
      isClosed: this.closed,
      hadEpipe: this.epipeSeen,
    };
  }

  private enqueueOrWrite(payload: string, isNotification: boolean): boolean {
    if (this.closed || this.output.destroyed || this.output.writableEnded) {
      this.closed = true;
      return false;
    }
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (this.waitingForDrain || this.queuedWriteCount > 0) {
      if (isNotification) {
        if (
          this.queuedWriteCount >= this.maxQueuedWrites ||
          this.queuedBytes + bytes > this.maxQueuedBytes
        ) {
          this.droppedWrites++;
          this.onDrop?.({
            kind: 'notification',
            queuedWrites: this.queuedWriteCount,
            queuedBytes: this.queuedBytes,
          });
          return false;
        }
        this.notificationQueue.push({ payload, bytes });
        this.queuedBytes += bytes;
        this.syncBackpressureState();
        return false;
      }

      // RPC response/error: evict oldest queued notifications first to keep total queue bounded
      while (
        this.notificationQueue.length > 0 &&
        (this.queuedWriteCount >= this.maxQueuedWrites ||
          this.queuedBytes + bytes > this.maxQueuedBytes)
      ) {
        const evicted = this.notificationQueue.shift()!;
        this.queuedBytes = Math.max(0, this.queuedBytes - evicted.bytes);
        this.droppedWrites++;
        this.onDrop?.({
          kind: 'notification',
          queuedWrites: this.queuedWriteCount,
          queuedBytes: this.queuedBytes,
        });
      }

      if (
        this.responseQueue.length >= this.maxReservedResponseWrites ||
        this.queuedResponseBytes + bytes > this.maxQueuedBytes
      ) {
        this.droppedWrites++;
        this.droppedResponses++;
        this.onDrop?.({
          kind: 'response',
          queuedWrites: this.queuedWriteCount,
          queuedBytes: this.queuedBytes,
        });
        return false;
      }

      this.responseQueue.push({ payload, bytes });
      this.queuedBytes += bytes;
      this.queuedResponseBytes += bytes;
      this.syncBackpressureState();
      return false;
    }
    const ok = this.writeChunk(payload);
    this.syncBackpressureState();
    return ok;
  }

  send(msg: Record<string, unknown>): boolean {
    const payload = `${JSON.stringify(msg)}\n`;
    return this.enqueueOrWrite(payload, msg.id === undefined);
  }

  sendBatch(responses: readonly Record<string, unknown>[]): boolean {
    if (responses.length === 0) {
      return true;
    }
    const payload = `${JSON.stringify(responses)}\n`;
    return this.enqueueOrWrite(payload, false);
  }

  sendNotification(method: string, params: Record<string, unknown>): boolean {
    return this.send({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  sendError(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown
  ): boolean {
    return this.send({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });
  }

  sendToolError(id: string | number, message: string): boolean {
    return this.send({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: {
          ok: false,
          error: message,
        },
      },
    });
  }

  canAcceptRequest(count = 1): boolean {
    const needed = Math.max(1, Math.floor(count));
    return this.activeSlots + needed <= this.maxConcurrent;
  }

  trackRequest(task: Promise<void>, weight = 1): void {
    const slots = Math.max(0, Math.floor(weight));
    const wrapped = task.catch(() => {
      // Request errors are converted to JSON-RPC responses by the router
    });
    this.inFlight.add(wrapped);
    this.activeSlots += slots;
    this.syncBackpressureState();
    void wrapped.finally(() => {
      this.inFlight.delete(wrapped);
      this.activeSlots = Math.max(0, this.activeSlots - slots);
      this.syncBackpressureState();
    });
  }

  async flushWrites(timeoutMs = 2000): Promise<void> {
    if (this.closed || (!this.waitingForDrain && this.queuedWriteCount === 0)) {
      return;
    }
    await new Promise<void>((resolveWait) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveWait();
      };
      const timer = setTimeout(done, Math.max(10, timeoutMs));
      timer.unref?.();
      this.drainWaiters.push(done);
    });
  }

  async drain(timeoutMs = 3000): Promise<void> {
    if (this.inFlight.size > 0) {
      const pending = Promise.allSettled([...this.inFlight]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolveTimeout) => {
          timer = setTimeout(resolveTimeout, Math.max(10, timeoutMs));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    await this.flushWrites(Math.min(1000, timeoutMs));
  }

  dispose(): void {
    this.closed = true;
    this.responseQueue.length = 0;
    this.notificationQueue.length = 0;
    this.queuedBytes = 0;
    this.queuedResponseBytes = 0;
    this.waitingForDrain = false;
    this.output.off('error', this.onStreamError);
    this.output.off('drain', this.onStreamDrain);
    this.output.off('close', this.onStreamClose);
    this.syncBackpressureState();
    this.notifyDrainWaiters();
  }

  private syncBackpressureState(): void {
    // Pause stdin only on stdout drain/queue backpressure so notifications/cancelled and ping
    // remain readable even when maxConcurrent in-flight slots are saturated.
    const shouldPause = !this.closed && (this.waitingForDrain || this.queuedWriteCount > 0);
    if (shouldPause !== this.backpressureActive) {
      this.backpressureActive = shouldPause;
      this.onBackpressureChange?.(shouldPause);
    }
  }

  private writeChunk(chunk: string): boolean {
    try {
      const ok = this.output.write(chunk);
      if (!ok) {
        this.waitingForDrain = true;
      }
      return ok;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
        this.epipeSeen = true;
      }
      this.closed = true;
      this.responseQueue.length = 0;
      this.notificationQueue.length = 0;
      this.queuedBytes = 0;
      this.queuedResponseBytes = 0;
      this.waitingForDrain = false;
      this.syncBackpressureState();
      this.notifyDrainWaiters();
      return false;
    }
  }

  private flushQueue(): void {
    while (!this.closed && !this.waitingForDrain && this.queuedWriteCount > 0) {
      const isResponse = this.responseQueue.length > 0;
      const next = isResponse
        ? this.responseQueue.shift()!
        : this.notificationQueue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - next.bytes);
      if (isResponse) {
        this.queuedResponseBytes = Math.max(0, this.queuedResponseBytes - next.bytes);
      }
      this.writeChunk(next.payload);
    }
    this.syncBackpressureState();
    if (!this.waitingForDrain && this.queuedWriteCount === 0) {
      this.notifyDrainWaiters();
    }
  }

  private notifyDrainWaiters(): void {
    while (this.drainWaiters.length > 0) {
      const waiter = this.drainWaiters.shift();
      waiter?.();
    }
  }
}
