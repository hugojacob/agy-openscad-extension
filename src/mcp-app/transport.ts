// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { Writable } from 'node:stream';

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcParseOutcome =
  | { kind: 'empty' }
  | { kind: 'request'; request: JsonRpcRequest }
  | { kind: 'error'; id: string | number | null; code: number; message: string };

export interface JsonRpcTransportOptions {
  output?: Writable;
  maxConcurrent?: number;
}

/**
 * Strictly parses a single newline-delimited JSON-RPC 2.0 message line.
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
    record.id !== null &&
    typeof record.id !== 'string' &&
    typeof record.id !== 'number'
  ) {
    return {
      kind: 'error',
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: 'Invalid Request: "id" must be a string, number, or null',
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
    };
  }

  return {
    kind: 'request',
    request: {
      jsonrpc: '2.0',
      ...(record.id !== undefined ? { id: record.id as string | number | null } : {}),
      method: record.method,
      ...(record.params !== undefined ? { params: record.params as Record<string, unknown> } : {}),
    },
  };
}

/**
 * Stdio JSON-RPC 2.0 transport with EPIPE resilience, write backpressure buffering,
 * bounded in-flight concurrency tracking, and graceful drain on shutdown.
 */
export class JsonRpcTransport {
  private readonly output: Writable;
  private readonly maxConcurrent: number;
  private readonly pendingWriteQueue: string[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private readonly drainWaiters: Array<() => void> = [];
  private waitingForDrain = false;
  private closed = false;
  private epipeSeen = false;
  private readonly onStreamError: (err: NodeJS.ErrnoException) => void;
  private readonly onStreamDrain: () => void;
  private readonly onStreamClose: () => void;

  constructor(options: JsonRpcTransportOptions = {}) {
    this.output = options.output ?? process.stdout;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 32));

    this.onStreamError = (err: NodeJS.ErrnoException) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
        this.epipeSeen = true;
      }
      this.closed = true;
      this.pendingWriteQueue.length = 0;
      this.waitingForDrain = false;
      this.notifyDrainWaiters();
    };

    this.onStreamDrain = () => {
      this.waitingForDrain = false;
      this.flushQueue();
    };

    this.onStreamClose = () => {
      this.closed = true;
      this.pendingWriteQueue.length = 0;
      this.waitingForDrain = false;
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
    return this.inFlight.size;
  }

  get queuedWriteCount(): number {
    return this.pendingWriteQueue.length;
  }

  get concurrencyLimit(): number {
    return this.maxConcurrent;
  }

  send(msg: Record<string, unknown>): boolean {
    if (this.closed || this.output.destroyed || this.output.writableEnded) {
      this.closed = true;
      return false;
    }
    const payload = `${JSON.stringify(msg)}\n`;
    if (this.waitingForDrain || this.pendingWriteQueue.length > 0) {
      this.pendingWriteQueue.push(payload);
      return false;
    }
    return this.writeChunk(payload);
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

  canAcceptRequest(): boolean {
    return this.inFlight.size < this.maxConcurrent;
  }

  trackRequest(task: Promise<void>): void {
    const wrapped = task.catch(() => {
      // Request errors are converted to JSON-RPC responses by the router
    });
    this.inFlight.add(wrapped);
    void wrapped.finally(() => {
      this.inFlight.delete(wrapped);
    });
  }

  async flushWrites(timeoutMs = 2000): Promise<void> {
    if (this.closed || (!this.waitingForDrain && this.pendingWriteQueue.length === 0)) {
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
    this.pendingWriteQueue.length = 0;
    this.waitingForDrain = false;
    this.output.off('error', this.onStreamError);
    this.output.off('drain', this.onStreamDrain);
    this.output.off('close', this.onStreamClose);
    this.notifyDrainWaiters();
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
      this.pendingWriteQueue.length = 0;
      this.waitingForDrain = false;
      this.notifyDrainWaiters();
      return false;
    }
  }

  private flushQueue(): void {
    while (!this.closed && !this.waitingForDrain && this.pendingWriteQueue.length > 0) {
      const next = this.pendingWriteQueue.shift()!;
      this.writeChunk(next);
    }
    if (!this.waitingForDrain && this.pendingWriteQueue.length === 0) {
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
