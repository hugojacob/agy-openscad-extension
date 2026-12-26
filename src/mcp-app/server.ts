// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createInterface } from 'node:readline';
import { createMcpServerHandler } from './requestRouter.ts';
import { JsonRpcTransport, parseJsonRpcLine } from './transport.ts';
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
    process.stderr.write(`[openscad-preview] ${NODE_RUNTIME_INFO.warning}\n`);
  }

  const transport = new JsonRpcTransport({
    output: process.stdout,
    maxConcurrent: SERVER_MAX_CONCURRENT_REQUESTS,
  });
  const handler = createMcpServerHandler({ transport });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let shuttingDown = false;

  const shutdownAndExit = (code: number, cancelActiveJobs: boolean): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    rl.close();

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

  rl.on('line', (line) => {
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
  });

  rl.on('close', () => {
    shutdownAndExit(0, false);
  });
  process.on('SIGINT', () => shutdownAndExit(0, true));
  process.on('SIGTERM', () => shutdownAndExit(0, true));
}

startStdioMcpServer();
