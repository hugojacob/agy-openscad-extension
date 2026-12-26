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
  parseJsonRpcLine,
  type BoundedLineReader,
} from './transport.ts';
import { ensureValidProcessCwd } from './wasmEngine.ts';
import {
  NODE_RUNTIME_INFO,
  disposeWasmPool,
  getWasmPoolIfInitialized,
} from './wasmRuntime.ts';

const SERVER_MAX_CONCURRENT_REQUESTS = 32;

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
      const parsed = parseJsonRpcLine(line);
      if (parsed.kind === 'empty') {
        return;
      }
      if (parsed.kind === 'error') {
        transport.sendError(parsed.id, parsed.code, parsed.message);
        return;
      }

      const req = parsed.request;
      if (req.method !== 'notifications/cancelled' && !transport.canAcceptRequest()) {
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
