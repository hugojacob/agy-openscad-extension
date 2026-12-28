// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { defaultServerLogger } from './logger.ts';
import { createMcpServerHandler } from './requestRouter.ts';
import { getDefaultServerContext } from './serverContext.ts';
import {
  JSONRPC_INVALID_REQUEST,
  JsonRpcTransport,
  MAX_JSONRPC_LINE_BYTES,
  createBoundedLineReader,
  parseJsonRpcFrame,
  type BoundedLineReader,
  type JsonRpcReplySink,
} from './transport.ts';
import { ensureValidProcessCwd } from './wasmEngine.ts';
import {
  NODE_RUNTIME_INFO,
  disposeWasmPool,
  getWasmPoolIfInitialized,
} from './wasmRuntime.ts';

const SERVER_MAX_CONCURRENT_REQUESTS = 32;

function isConcurrencyExemptMethod(method: string): boolean {
  return (
    method === 'notifications/cancelled' ||
    method === 'notifications/initialized' ||
    method === 'ping'
  );
}

function createBatchReplyCollector(
  transport: JsonRpcTransport,
  collected: Record<string, unknown>[]
): JsonRpcReplySink {
  return {
    send: (msg) => {
      collected.push(msg);
      return true;
    },
    sendNotification: (method, params) => transport.sendNotification(method, params),
    sendError: (id, code, message, data) => {
      collected.push({
        jsonrpc: '2.0',
        id,
        error: {
          code,
          message,
          ...(data !== undefined ? { data } : {}),
        },
      });
      return true;
    },
    sendToolError: (id, message) => {
      collected.push({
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
      return true;
    },
  };
}

export function startStdioMcpServer(): void {
  ensureValidProcessCwd();
  if (!NODE_RUNTIME_INFO.isSupported && NODE_RUNTIME_INFO.warning) {
    defaultServerLogger.warn(NODE_RUNTIME_INFO.warning, { component: 'server' });
  }

  let reader: BoundedLineReader | null = null;
  const transport = new JsonRpcTransport({
    output: process.stdout,
    maxConcurrent: SERVER_MAX_CONCURRENT_REQUESTS,
    onBackpressureChange: (paused) => {
      if (paused) {
        reader?.pause();
      } else {
        reader?.resume();
      }
    },
    onDrop: ({ kind, queuedWrites, queuedBytes }) => {
      if (kind === 'response') {
        defaultServerLogger.warn('Dropped outbound JSON-RPC response due to saturated write queue', {
          component: 'transport',
          queuedWrites,
          queuedBytes,
        });
      } else {
        defaultServerLogger.debug('Dropped outbound JSON-RPC notification due to saturated queue', {
          component: 'transport',
          queuedWrites,
          queuedBytes,
        });
      }
    },
  });
  const serverContext = getDefaultServerContext();
  const handler = createMcpServerHandler({ transport, serverContext });

  let shuttingDown = false;
  const shutdownAndExit = (code: number, cancelActiveJobs: boolean): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    reader?.close();

    const finish = async (): Promise<void> => {
      try {
        if (cancelActiveJobs) {
          getWasmPoolIfInitialized()?.cancel();
        }
        await transport.drain(cancelActiveJobs ? 1000 : 2000);
      } finally {
        await disposeWasmPool();
        transport.dispose();
        process.exit(code);
      }
    };
    void finish();
  };

  reader = createBoundedLineReader(process.stdin, {
    maxLineBytes: MAX_JSONRPC_LINE_BYTES,
    onLine: (line) => {
      const negotiated = handler.getNegotiatedProtocolVersion();
      const allowBatch = negotiated === '2025-03-26' || negotiated === '2024-11-05';
      const parsed = parseJsonRpcFrame(line, { allowBatch });
      if (parsed.kind === 'empty') {
        return;
      }
      if (parsed.kind === 'error') {
        if (!parsed.suppressReply) {
          transport.sendError(parsed.id, parsed.code, parsed.message);
        }
        return;
      }

      if (parsed.kind === 'batch') {
        const nonExemptCount = parsed.items.filter(
          (item) => item.kind === 'request' && !isConcurrencyExemptMethod(item.request.method)
        ).length;
        if (nonExemptCount > 0 && !transport.canAcceptRequest(nonExemptCount)) {
          const busyReplies: Record<string, unknown>[] = [];
          for (const item of parsed.items) {
            if (item.kind === 'error' && !item.suppressReply) {
              busyReplies.push({
                jsonrpc: '2.0',
                id: item.id,
                error: { code: item.code, message: item.message },
              });
            } else if (
              item.kind === 'request' &&
              item.request.id !== undefined &&
              item.request.id !== null
            ) {
              busyReplies.push({
                jsonrpc: '2.0',
                id: item.request.id,
                error: {
                  code: -32000,
                  message: `Server busy: exceeded maximum concurrent request limit (${transport.concurrencyLimit}).`,
                },
              });
            }
          }
          if (busyReplies.length > 0) {
            transport.sendBatch(busyReplies);
          }
          return;
        }

        const batchReplies: Record<string, unknown>[] = [];
        const collector = createBatchReplyCollector(transport, batchReplies);
        const batchTask = (async () => {
          const tasks: Promise<void>[] = [];
          for (const item of parsed.items) {
            if (item.kind === 'error') {
              if (!item.suppressReply) {
                collector.sendError(item.id, item.code, item.message);
              }
            } else if (item.kind === 'request') {
              tasks.push(handler.handleRequest(item.request, collector));
            }
          }
          await Promise.allSettled(tasks);
          if (batchReplies.length > 0) {
            transport.sendBatch(batchReplies);
          }
        })();
        transport.trackRequest(batchTask, nonExemptCount);
        return;
      }

      const req = parsed.request;
      if (!isConcurrencyExemptMethod(req.method) && !transport.canAcceptRequest()) {
        if (req.id !== undefined && req.id !== null) {
          transport.sendError(
            req.id,
            -32000,
            `Server busy: exceeded maximum concurrent request limit (${transport.concurrencyLimit}).`
          );
        }
        return;
      }

      transport.trackRequest(handler.handleRequest(req));
    },
    onOversizedLine: (byteLength, maxBytes) => {
      defaultServerLogger.warn('Rejected oversized stdin JSON-RPC line', {
        component: 'server',
        byteLength,
        maxBytes,
      });
      transport.sendError(
        null,
        JSONRPC_INVALID_REQUEST,
        `Invalid Request: message exceeds maximum line size (${maxBytes} bytes).`
      );
    },
    onClose: () => {
      shutdownAndExit(0, false);
    },
  });

  process.on('SIGINT', () => shutdownAndExit(0, true));
  process.on('SIGTERM', () => shutdownAndExit(0, true));
  process.on('unhandledRejection', (reason) => {
    defaultServerLogger.error('Unhandled promise rejection in MCP server', {
      component: 'server',
      error: reason,
    });
  });
  process.on('uncaughtException', (err) => {
    defaultServerLogger.error('Uncaught exception in MCP server; shutting down', {
      component: 'server',
      error: err,
    });
    shutdownAndExit(1, true);
  });
}

startStdioMcpServer();
