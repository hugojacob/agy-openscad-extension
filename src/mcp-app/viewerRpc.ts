// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

export interface ViewerRpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface ViewerRpcRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ViewerRpcWindowLike {
  parent: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  addEventListener(type: 'message', listener: (event: MessageEvent<ViewerRpcMessage>) => void): void;
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<ViewerRpcMessage>) => void
  ): void;
}

export interface ViewerRpcClientOptions {
  hostWindow?: ViewerRpcWindowLike;
  defaultTimeoutMs?: number;
  onNotification?: (method: string, params: Record<string, unknown> | undefined) => void;
}

export interface ViewerRpcClient {
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: ViewerRpcRequestOptions
  ): Promise<Record<string, unknown>>;
  notify(method: string, params?: Record<string, unknown>): void;
  getPendingCount(): number;
  getPinnedOrigin(): string | null;
  dispose(): void;
}

interface PendingViewerRpcEntry {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

const VIEWER_RPC_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Hardened MCP Apps (`io.modelcontextprotocol/ui`) postMessage JSON-RPC 2.0 client.
 * - Strictly verifies `event.source === window.parent`.
 * - Pins the parent host `targetOrigin` once established by a non-opaque response (e.g. `ui/initialize`).
 * - Enforces per-request timeouts, optional AbortSignal cancellation, and zero-leak cleanup on dispose.
 */
export function createViewerRpcClient(options: ViewerRpcClientOptions = {}): ViewerRpcClient {
  const hostWin: ViewerRpcWindowLike =
    options.hostWindow ?? (window as unknown as ViewerRpcWindowLike);
  const defaultTimeoutMs = Math.max(
    100,
    Math.floor(options.defaultTimeoutMs ?? VIEWER_RPC_DEFAULT_TIMEOUT_MS)
  );
  const pending = new Map<number, PendingViewerRpcEntry>();
  let nextId = 0;
  let pinnedOrigin: string | null = null;
  let disposed = false;

  const currentTargetOrigin = (): string => pinnedOrigin ?? '*';

  const settlePending = (
    id: number,
    outcome: { ok: true; value: Record<string, unknown> } | { ok: false; error: Error }
  ): void => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (outcome.ok) {
      entry.resolve(outcome.value);
    } else {
      entry.reject(outcome.error);
    }
  };

  const handleMessage = (event: MessageEvent<ViewerRpcMessage>): void => {
    if (disposed) return;
    if (typeof window !== 'undefined' && hostWin === window && event.source !== window.parent) {
      return;
    }
    if (event.source !== hostWin.parent) return;
    if (pinnedOrigin && event.origin !== pinnedOrigin) {
      return;
    }
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;

    if (!pinnedOrigin && typeof event.origin === 'string' && event.origin && event.origin !== 'null') {
      pinnedOrigin = event.origin;
    }

    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      if (msg.error) {
        settlePending(msg.id, {
          ok: false,
          error: new Error(msg.error.message || 'Host JSON-RPC error'),
        });
      } else {
        settlePending(msg.id, { ok: true, value: msg.result ?? {} });
      }
      return;
    }

    if (typeof msg.method === 'string' && options.onNotification) {
      options.onNotification(msg.method, msg.params);
    }
  };

  hostWin.addEventListener('message', handleMessage);

  return {
    request(
      method: string,
      params: Record<string, unknown> = {},
      reqOptions: ViewerRpcRequestOptions = {}
    ): Promise<Record<string, unknown>> {
      if (disposed) {
        return Promise.reject(new Error('MCP Apps RPC client has been disposed.'));
      }
      if (reqOptions.signal?.aborted) {
        return Promise.reject(new Error(`MCP Apps RPC request "${method}" aborted.`));
      }

      const id = ++nextId;
      const timeoutMs = Math.max(
        50,
        Math.floor(reqOptions.timeoutMs ?? defaultTimeoutMs)
      );

      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          settlePending(id, {
            ok: false,
            error: new Error(`MCP Apps RPC request "${method}" timed out after ${timeoutMs} ms.`),
          });
        }, timeoutMs);

        let cleanupAbort: (() => void) | undefined;
        if (reqOptions.signal) {
          const sig = reqOptions.signal;
          const onAbort = () => {
            settlePending(id, {
              ok: false,
              error: new Error(`MCP Apps RPC request "${method}" aborted.`),
            });
          };
          sig.addEventListener('abort', onAbort, { once: true });
          cleanupAbort = () => sig.removeEventListener('abort', onAbort);
        }

        pending.set(id, { resolve, reject, timer, cleanupAbort });
        try {
          hostWin.parent.postMessage(
            { jsonrpc: '2.0', id, method, params },
            currentTargetOrigin()
          );
        } catch (err) {
          settlePending(id, {
            ok: false,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      });
    },

    notify(method: string, params: Record<string, unknown> = {}): void {
      if (disposed) return;
      try {
        hostWin.parent.postMessage({ jsonrpc: '2.0', method, params }, currentTargetOrigin());
      } catch {
        // Ignore postMessage failure if parent frame was detached or unloaded
      }
    },

    getPendingCount(): number {
      return pending.size;
    },

    getPinnedOrigin(): string | null {
      return pinnedOrigin;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      hostWin.removeEventListener('message', handleMessage);
      const ids = Array.from(pending.keys());
      for (const id of ids) {
        settlePending(id, {
          ok: false,
          error: new Error('MCP Apps RPC client disposed before response arrived.'),
        });
      }
    },
  };
}
