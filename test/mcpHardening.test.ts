// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import test from 'node:test';
import {
  withAdvisoryFileLockAsync,
  writeFileAtomicSafe,
  writeFileAtomicSafeAsync,
} from '../src/mcp-app/atomicFs.ts';
import { DeferredAssetStore } from '../src/mcp-app/deferredAssets.ts';
import { evaluateScadDiff } from '../src/mcp-app/diffService.ts';
import { evaluateScadExport } from '../src/mcp-app/exportService.ts';
import { IterationStore, computeModelKey } from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import {
  AuthorizedProjectRegistry,
  MAX_OVERRIDE_KEYS,
  MAX_OVERRIDE_STRING_LENGTH,
  MAX_OVERRIDE_VECTOR_LENGTH,
  sanitizeOverrides,
} from '../src/mcp-app/pathSecurity.ts';
import { evaluateScad } from '../src/mcp-app/previewService.ts';
import {
  negotiateProtocolVersion,
  validateToolArguments,
} from '../src/mcp-app/protocolValidation.ts';
import { dispatchRenderScadAction } from '../src/mcp-app/renderActions.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import {
  pruneSnapshotDirFifo,
  pruneSnapshotDirFifoAsync,
  saveSnapshotPngAsync,
} from '../src/mcp-app/snapshotStore.ts';
import {
  clearViewerHtmlCache,
  getViewerHtml,
  writeStandalonePreviewHtml,
  writeStandalonePreviewHtmlAsync,
} from '../src/mcp-app/standaloneHtml.ts';
import { MCP_TOOLS, findToolDefinition } from '../src/mcp-app/toolsSchema.ts';
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_SERVER_NOT_INITIALIZED,
  JsonRpcTransport,
  createBoundedLineReader,
  parseJsonRpcLine,
} from '../src/mcp-app/transport.ts';
import {
  createViewerRpcClient,
  type ViewerRpcMessage,
  type ViewerRpcWindowLike,
} from '../src/mcp-app/viewerRpc.ts';
import { ensureWorkspaceGitRepoAsync } from '../src/mcp-app/workspaceHistoryGit.ts';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');

class CaptureWritable extends EventEmitter {
  public readonly chunks: string[] = [];
  public destroyed = false;
  public writableEnded = false;
  public returnFalseOnWrite = false;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.returnFalseOnWrite;
  }

  messages(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

function makeTinyPngBase64(): string {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(16, 16);
  buf.writeUInt32BE(16, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  buf[26] = 0;
  buf[27] = 0;
  buf[28] = 0;
  return buf.toString('base64');
}

test('P0: MCP lifecycle gate rejects pre-init calls (-32002), allows pre-init ping, rejects duplicate init, supports 2025-06-18, outputSchema, logging/setLevel, and notifications/progress', async () => {
  const out = new CaptureWritable();
  const stderrLines: string[] = [];
  const logger = new ServerLogger({
    stderrMinLevel: 'warning',
    stderrWriter: (line) => stderrLines.push(line),
  });
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-p0-'));
  try {
    const sctx = createServerContext({
      iterationStore: new IterationStore({ rootDir: join(tmpDir, 'iters') }),
      authorizedProjects: new AuthorizedProjectRegistry(8),
      deferredAssets: new DeferredAssetStore(8, 1024 * 1024),
      logger,
      getViewerHtml: () => '<html><body>viewer</body></html>',
    });
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const handler = createMcpServerHandler({ transport, serverContext: sctx });

    assert.equal(handler.getLifecycleState(), 'uninitialized');

    // 1. Pre-init ping succeeds
    await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} });

    // 2. Pre-init tools/list and tools/call are rejected with -32002
    await handler.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'preview_openscad', arguments: {} },
    });

    // 3. Initialize with 2025-06-18 succeeds and advertises logging capability
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      },
    });
    assert.equal(handler.getLifecycleState(), 'initialized');
    assert.equal(handler.getNegotiatedProtocolVersion(), '2025-06-18');
    await handler.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    // 4. Duplicate initialize rejected with -32600
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });

    // 5. logging/setLevel validates level and forwards notifications/message
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'logging/setLevel',
      params: { level: 'bogus' },
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'logging/setLevel',
      params: { level: 'debug' },
    });

    // 6. tools/list declares outputSchema on every tool
    await handler.handleRequest({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} });

    // 7. tools/call with _meta.progressToken emits notifications/progress + notifications/message
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'export_openscad',
        arguments: {},
        _meta: { progressToken: 'prog-export-1' },
      },
    });

    const msgs = out.messages();
    const byId = new Map(msgs.filter((m) => m.id !== undefined).map((m) => [m.id, m]));

    assert.deepEqual(byId.get(1)?.result, {});
    assert.equal((byId.get(2)?.error as { code?: number })?.code, JSONRPC_SERVER_NOT_INITIALIZED);
    assert.equal((byId.get(3)?.error as { code?: number })?.code, JSONRPC_SERVER_NOT_INITIALIZED);

    const initResult = byId.get(4)?.result as {
      protocolVersion: string;
      capabilities: { logging?: Record<string, unknown> };
    };
    assert.equal(initResult.protocolVersion, '2025-06-18');
    assert.ok(initResult.capabilities.logging);

    assert.equal((byId.get(5)?.error as { code?: number })?.code, JSONRPC_INVALID_REQUEST);
    assert.equal((byId.get(6)?.error as { code?: number })?.code, JSONRPC_INVALID_PARAMS);
    assert.deepEqual(byId.get(7)?.result, {});

    const tools = (byId.get(8)?.result as { tools: typeof MCP_TOOLS }).tools;
    assert.equal(tools.length, 6);
    for (const tool of tools) {
      assert.equal(tool.outputSchema.type, 'object', `${tool.name} must declare outputSchema`);
    }

    const logNotifications = msgs.filter((m) => m.method === 'notifications/message');
    assert.ok(logNotifications.length >= 1, 'expected structured notifications/message after logging/setLevel');
    const logData = (logNotifications[0].params as { data?: { rpcId?: number } })?.data;
    assert.equal(logData?.rpcId, 9);

    const progressNotifications = msgs.filter((m) => m.method === 'notifications/progress');
    assert.ok(
      progressNotifications.length >= 1,
      'expected notifications/progress when _meta.progressToken is supplied'
    );
    assert.equal(
      (progressNotifications[0].params as { progressToken?: string })?.progressToken,
      'prog-export-1'
    );

    assert.equal(negotiateProtocolVersion('2025-06-18'), '2025-06-18');
    assert.equal(negotiateProtocolVersion('2025-03-26'), '2025-03-26');
    assert.equal(stderrLines.length, 0);
    transport.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1: snapshotStore symlink/atomic hardening, sanitizeOverrides bounds, bounded stdin line reader, outbound queue cap, and backpressure signalling', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-p1-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-p1-out-'));
  try {
    // 1. snapshotStore refuses symlinked snapshot dir & lstat-only FIFO skips symlinks
    const symSnapDir = join(tmpDir, 'sym-snaps');
    symlinkSync(outsideDir, symSnapDir);
    await assert.rejects(
      () => saveSnapshotPngAsync({ pngBase64: makeTinyPngBase64(), snapshotDir: symSnapDir }),
      /symlink/i
    );

    const realSnapDir = join(tmpDir, 'snaps');
    const saved1 = await saveSnapshotPngAsync({
      pngBase64: makeTinyPngBase64(),
      displayName: 'part.scad',
      snapshotDir: realSnapDir,
      fifoLimit: 2,
    });
    assert.ok(existsSync(saved1.path));
    // No temp files left behind
    assert.equal(
      readdirSync(realSnapDir).filter((f) => f.includes('.openscad-snap-')).length,
      0
    );

    // Plant a symlinked .png inside snap dir — pruneSnapshotDirFifo must NOT follow or unlink it
    const outsideTarget = join(outsideDir, 'keep.png');
    writeFileSync(outsideTarget, 'keep');
    const symPng = join(realSnapDir, '0000-oldest-sym.png');
    symlinkSync(outsideTarget, symPng);
    await saveSnapshotPngAsync({
      pngBase64: makeTinyPngBase64(),
      displayName: 'part.scad',
      snapshotDir: realSnapDir,
      fifoLimit: 1,
    });
    const pruned = pruneSnapshotDirFifo(realSnapDir, 1);
    assert.equal(pruned, 0); // already pruned to 1 regular file; symlink ignored
    assert.equal(readFileSync(outsideTarget, 'utf8'), 'keep');

    // 2. sanitizeOverrides enforces key count, string length, vector length, and finite numbers
    const hugeOverrides: Record<string, unknown> = {
      okStr: 'x'.repeat(MAX_OVERRIDE_STRING_LENGTH + 500),
      badNan: Number.NaN,
      badInf: Number.POSITIVE_INFINITY,
      badVec: Array.from({ length: MAX_OVERRIDE_VECTOR_LENGTH + 5 }, (_, i) => i),
      okVec: [1, 2, 3],
    };
    for (let i = 0; i < MAX_OVERRIDE_KEYS + 30; i++) {
      hugeOverrides[`k_${i}`] = i;
    }
    const clean = sanitizeOverrides(hugeOverrides);
    assert.equal(Object.keys(clean).length, MAX_OVERRIDE_KEYS);
    assert.equal((clean.okStr as string).length, MAX_OVERRIDE_STRING_LENGTH);
    assert.equal(clean.badNan, undefined);
    assert.equal(clean.badInf, undefined);
    assert.equal(clean.badVec, undefined);
    assert.deepEqual(clean.okVec, [1, 2, 3]);

    // 3. createBoundedLineReader rejects oversized lines without OOM buffering
    const pass = new PassThrough();
    const lines: string[] = [];
    const oversized: number[] = [];
    let closedCount = 0;
    const reader = createBoundedLineReader(pass as unknown as Readable, {
      maxLineBytes: 512,
      onLine: (line) => lines.push(line),
      onOversizedLine: (bytes) => oversized.push(bytes),
      onClose: () => {
        closedCount++;
      },
    });
    pass.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    pass.write(`${'a'.repeat(1024)}\n`);
    pass.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    pass.end();
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(lines.length, 2);
    assert.equal(oversized.length, 1);
    assert.equal(oversized[0], 1024);
    assert.equal(closedCount, 1);
    reader.close();

    // 4. JsonRpcTransport enforces maxReservedResponseWrites + notification queue eviction + backpressure pause/resume
    const bpOut = new CaptureWritable();
    bpOut.returnFalseOnWrite = true;
    const bpStates: boolean[] = [];
    const bpTransport = new JsonRpcTransport({
      output: bpOut as unknown as Writable,
      maxQueuedWrites: 2,
      maxReservedResponseWrites: 2,
      onBackpressureChange: (paused) => bpStates.push(paused),
    });
    bpTransport.send({ jsonrpc: '2.0', id: 1, result: {} }); // writes immediately, triggers waitingForDrain
    bpTransport.send({ jsonrpc: '2.0', id: 2, result: {} }); // queued response #1
    bpTransport.send({ jsonrpc: '2.0', id: 3, result: {} }); // queued response #2
    bpTransport.send({ jsonrpc: '2.0', id: 4, result: {} }); // dropped response (exceeds maxReservedResponseWrites=2)
    assert.equal(bpTransport.queuedWriteCount, 2);
    assert.equal(bpTransport.droppedWriteCount, 1);
    assert.equal(bpTransport.droppedResponseCount, 1);
    assert.equal(bpStates[0], true);

    // Notifications evict oldest notification without dropping reserved responses
    bpTransport.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { seq: 1 } });
    bpTransport.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { seq: 2 } });
    bpTransport.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { seq: 3 } });
    assert.equal(bpTransport.droppedResponseCount, 1, 'notifications must never evict reserved responses');

    bpOut.returnFalseOnWrite = false;
    bpOut.emit('drain');
    assert.equal(bpTransport.queuedWriteCount, 0);
    assert.equal(bpStates[bpStates.length - 1], false);
    bpTransport.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('P2: IterationStore.recordIterationAsync serializes concurrent multi-writer updates via advisory lockfile and reclaims stale locks', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-p2-'));
  try {
    const storeRoot = join(tmpDir, 'iters');
    const storeA = new IterationStore({ rootDir: storeRoot });
    const storeB = new IterationStore({ rootDir: storeRoot });

    // Fire 6 concurrent async writes from TWO independent IterationStore instances targeting the same model
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) => {
        const s = idx % 2 === 0 ? storeA : storeB;
        const size = 10 + idx * 5;
        const code = `cube([${size}, 10, 10]);\n`;
        return s.recordIterationAsync({
          displayName: 'concurrent.scad',
          trigger: 'llm',
          status: 'ok',
          mode: '3d',
          format: 'off',
          backend: 'manifold',
          depsSha256: String(idx + 1).repeat(64).slice(0, 64),
          entryFile: 'concurrent.scad',
          sourceCode: code,
          files: [{ path: 'concurrent.scad', content: code, encoding: 'utf8' }],
          overrides: {},
          parameters: [],
          logs: [],
          dataText: `OFF\n0 0 0\n# iter ${idx}\n`,
        });
      })
    );

    const modelKey = results[0].modelKey;
    const listed = storeA.listIterations(modelKey);
    assert.equal(listed.length, 6, 'all 6 concurrent writes must be preserved with zero lost updates');
    assert.equal(
      existsSync(join(storeRoot, 'models', modelKey, '.manifest.lock')),
      false,
      'advisory lockfile must be cleaned up after completion'
    );

    // Stale lockfile reclamation test
    const staleLock = join(tmpDir, 'stale.lock');
    writeFileSync(staleLock, '{"pid":999999}', 'utf8');
    const oldTime = new Date(Date.now() - 20_000);
    utimesSync(staleLock, oldTime, oldTime);
    const ran = await withAdvisoryFileLockAsync(
      staleLock,
      async () => 'reclaimed',
      { staleMs: 500, timeoutMs: 2000 }
    );
    assert.equal(ran, 'reclaimed');
    assert.equal(existsSync(staleLock), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P3 & P5: discriminated render_scad validation, non-eager mcp_config, isolated ServerContext DI, and direct in-process service/action tests', async () => {
  // 1. mcp_config.json keeps MCP tools non-eager (lazy/on-demand loading by design)
  const mcpCfg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'mcp_config.json'), 'utf8')) as {
    mcpServers: { openscad: { tools?: Record<string, { eager?: boolean }> } };
  };
  for (const [toolName, toolCfg] of Object.entries(mcpCfg.mcpServers.openscad.tools ?? {})) {
    assert.notEqual(
      toolCfg?.eager,
      true,
      `mcp_config.json must keep ${toolName} non-eager by design`
    );
  }

  // 2. Discriminated render_scad validation & numeric bounds
  const renderDef = findToolDefinition('render_scad')!;
  const missingPng = validateToolArguments(
    renderDef.inputSchema,
    { action: 'save_snapshot' },
    'render_scad'
  );
  assert.equal(missingPng.ok, false);
  if (!missingPng.ok) assert.match(missingPng.error, /pngBase64/);

  const missingDiffOp = validateToolArguments(
    renderDef.inputSchema,
    { action: 'diff_iterations', modelKey: 'a'.repeat(64) },
    'render_scad'
  );
  assert.equal(missingDiffOp.ok, false);
  if (!missingDiffOp.ok) assert.match(missingDiffOp.error, /fromIterationId/);

  const badTimeout = validateToolArguments(
    renderDef.inputSchema,
    { action: 'render', timeoutMs: 5 },
    'render_scad'
  );
  assert.equal(badTimeout.ok, false);
  if (!badTimeout.ok) assert.match(badTimeout.error, />= 50/);

  // 3. Direct in-process service & renderActions unit tests with isolated ServerContext
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-p5-'));
  try {
    const store1 = new IterationStore({ rootDir: join(tmpDir, 'store1') });
    const store2 = new IterationStore({ rootDir: join(tmpDir, 'store2') });
    const ctx1 = createServerContext({
      iterationStore: store1,
      authorizedProjects: new AuthorizedProjectRegistry(4),
      deferredAssets: new DeferredAssetStore(4, 64 * 1024),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const ctx2 = createServerContext({
      iterationStore: store2,
      authorizedProjects: new AuthorizedProjectRegistry(4),
      deferredAssets: new DeferredAssetStore(4, 64 * 1024),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    // Empty-input service calls stay completely isolated and fast in-process
    const emptyPreview = await evaluateScad({ serverContext: ctx1 });
    assert.equal(emptyPreview.isError, false);
    assert.equal(emptyPreview.structuredContent.empty, true);

    const emptyDiff = await evaluateScadDiff({ serverContext: ctx1 });
    assert.equal(emptyDiff.isError, false);
    assert.equal(emptyDiff.structuredContent.empty, true);

    const missingExportSrc = await evaluateScadExport({
      backend: 'manifold',
      overrides: {},
      serverContext: ctx1,
    });
    assert.equal(missingExportSrc.isError, true);

    // Register a workspace file ONLY in store1 (NOT in ctx1.authorizedProjects) to verify overwrite: true guard
    const scadFile = join(tmpDir, 'guarded.scad');
    writeFileSync(scadFile, 'cube(10);\n', 'utf8');
    const existingStl = join(tmpDir, 'guarded_v1.stl');
    writeFileSync(existingStl, 'ORIGINAL-STL-CONTENT', 'utf8');
    const realScad = realpathSync(scadFile);
    const { modelKey } = computeModelKey({ filePath: realScad });
    await store1.recordIterationAsync({
      filePath: realScad,
      displayName: 'guarded.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'c'.repeat(64),
      entryFile: 'guarded.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'guarded.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });

    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });

    // Unauthorized session export with overwrite: true must be refused without touching disk
    await dispatchRenderScadAction(
      { transport, id: 100, serverContext: ctx1 },
      { action: 'export', modelKey, exportFormat: 'stl', overwrite: true }
    );
    // Cancel action with uninitialized pool returns ok: true, cancelled: false
    await dispatchRenderScadAction(
      { transport, id: 101, serverContext: ctx1 },
      { action: 'cancel' }
    );
    // list_iterations on ctx2 sees 0 iterations (proving store1/store2 DI isolation)
    await dispatchRenderScadAction(
      { transport, id: 102, serverContext: ctx2 },
      { action: 'list_iterations', modelKey }
    );

    const msgs = out.messages();
    const byId = new Map(msgs.map((m) => [m.id, m]));

    const expRes = byId.get(100)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; error: string };
    };
    assert.equal(expRes.isError, true);
    assert.match(expRes.structuredContent.error, /authorized workspace session/i);
    assert.equal(readFileSync(existingStl, 'utf8'), 'ORIGINAL-STL-CONTENT');

    const cancelRes = byId.get(101)?.result as { structuredContent: { cancelled: boolean } };
    assert.equal(cancelRes.structuredContent.cancelled, false);

    const listCtx2 = byId.get(102)?.result as { structuredContent: { iterations: unknown[] } };
    assert.equal(listCtx2.structuredContent.iterations.length, 0);

    transport.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P4: viewerRpc pins parent origin after ui/initialize, rejects foreign sources/origins, enforces timeouts, AbortSignal, and zero-leak dispose', async () => {
  const listeners = new Set<(event: MessageEvent<ViewerRpcMessage>) => void>();
  const posted: Array<{ message: ViewerRpcMessage; targetOrigin: string }> = [];
  const fakeParent = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({ message: message as ViewerRpcMessage, targetOrigin });
    },
  };
  const fakeWindow: ViewerRpcWindowLike = {
    parent: fakeParent,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };
  const dispatchFrom = (
    source: unknown,
    origin: string,
    data: ViewerRpcMessage
  ): void => {
    const evt = { source, origin, data } as unknown as MessageEvent<ViewerRpcMessage>;
    for (const listener of listeners) {
      listener(evt);
    }
  };

  const notifications: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const client = createViewerRpcClient({
    hostWindow: fakeWindow,
    defaultTimeoutMs: 200,
    onNotification: (method, params) => notifications.push({ method, params }),
  });

  // 1. Initial ui/initialize uses '*' before parent origin is known, then pins origin on response
  const initPromise = client.request('ui/initialize', { protocolVersion: '2026-01-26' });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].targetOrigin, '*');
  assert.equal(client.getPendingCount(), 1);

  // Forged message from non-parent window must be ignored
  dispatchFrom({ other: true }, 'https://evil.example', {
    jsonrpc: '2.0',
    id: posted[0].message.id,
    result: { hijacked: true },
  });
  assert.equal(client.getPendingCount(), 1);

  // Legitimate response from parent pins origin
  dispatchFrom(fakeParent, 'https://antigravity.local', {
    jsonrpc: '2.0',
    id: posted[0].message.id,
    result: { hostContext: { theme: 'dark' } },
  });
  const initResult = await initPromise;
  assert.deepEqual(initResult, { hostContext: { theme: 'dark' } });
  assert.equal(client.getPendingCount(), 0);
  assert.equal(client.getPinnedOrigin(), 'https://antigravity.local');

  // 2. Subsequent notify & request strictly use pinned origin (no wildcard '*')
  client.notify('ui/notifications/initialized', {});
  assert.equal(posted[1].targetOrigin, 'https://antigravity.local');

  // 3. Mismatched origin notification is ignored; matching origin notification is routed
  dispatchFrom(fakeParent, 'https://attacker.example', {
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'light' },
  });
  assert.equal(notifications.length, 0);

  dispatchFrom(fakeParent, 'https://antigravity.local', {
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'light' },
  });
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].params, { theme: 'light' });

  // 4. Per-request timeout rejects cleanly and leaks zero pending entries
  await assert.rejects(
    () => client.request('tools/call', { name: 'render_scad' }, { timeoutMs: 60 }),
    /timed out/i
  );
  assert.equal(client.getPendingCount(), 0);

  // 5. AbortSignal cancels immediately and cleans up pending entry
  const ac = new AbortController();
  const abortedPromise = client.request('tools/call', { name: 'render_scad' }, { signal: ac.signal });
  assert.equal(client.getPendingCount(), 1);
  ac.abort();
  await assert.rejects(() => abortedPromise, /aborted/i);
  assert.equal(client.getPendingCount(), 0);

  // 6. dispose() rejects remaining in-flight calls and removes message listener
  const inflight = client.request('tools/call', { name: 'render_scad' });
  assert.equal(client.getPendingCount(), 1);
  client.dispose();
  await assert.rejects(() => inflight, /disposed/i);
  assert.equal(client.getPendingCount(), 0);
  assert.equal(listeners.size, 0);
});

test('snapshotStore saveSnapshotPngAsync serializes concurrent bursts in arrival order across aliases, survives mid-burst rejections, and enforces strict FIFO tiebreaking', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-snap-race-'));
  const snapDir = join(tmpDir, 'snapshots');
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-snap-race-out-'));
  try {
    const tinyPngBase64 = makeTinyPngBase64();
    const largePngBuf = Buffer.concat([
      Buffer.from(tinyPngBase64, 'base64'),
      Buffer.alloc(512 * 1024, 0x41),
    ]);
    const largePngBase64 = largePngBuf.toString('base64');

    // 1. Fire 30 concurrent saves with large (512 KiB) payloads on #1..#5 and tiny payloads on #6..#30
    // Without arrival-order serialization, #1..#5 finish writing AFTER #6..#30 and invert FIFO eviction.
    const saved = await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        saveSnapshotPngAsync({
          pngBase64: idx < 5 ? largePngBase64 : tinyPngBase64,
          displayName: `burst_${idx + 1}.scad`,
          snapshotDir: snapDir,
        })
      )
    );

    // Filenames must preserve monotonic (timestamp, sequence) arrival order, and prunedCount must be exact
    let prevTs = 0;
    let prevSeq = 0;
    for (let i = 0; i < saved.length; i++) {
      const m = /^snap-(\d+)-(\d+)-burst_(\d+)\.png$/.exec(basename(saved[i].path));
      assert.ok(m, `unexpected snapshot filename: ${saved[i].path}`);
      const ts = Number(m[1]);
      const seq = Number(m[2]);
      assert.equal(Number(m[3]), i + 1);
      assert.ok(ts >= prevTs, `snapshot timestamp regressed at #${i + 1}: ${ts} < ${prevTs}`);
      assert.ok(seq > prevSeq, `snapshot sequence did not advance at #${i + 1}: ${seq} <= ${prevSeq}`);
      assert.equal(
        saved[i].prunedCount,
        i < 20 ? 0 : 1,
        `unexpected prunedCount at burst #${i + 1}`
      );
      prevTs = ts;
      prevSeq = seq;
    }

    // Exactly 20 regular PNGs remain: oldest 10 evicted, newest 20 retained
    const remaining = readdirSync(snapDir).filter((f) => f.endsWith('.png'));
    assert.equal(remaining.length, 20);
    for (let i = 0; i < 10; i++) {
      assert.equal(existsSync(saved[i].path), false, `oldest snapshot #${i + 1} should be evicted`);
    }
    for (let i = 10; i < 30; i++) {
      assert.equal(existsSync(saved[i].path), true, `recent snapshot #${i + 1} should remain`);
    }

    // 2. Real mid-burst queued rejection (queue depth > 1 via Promise.allSettled) must not poison later tasks
    const nonDirPath = join(tmpDir, 'not-a-dir');
    writeFileSync(nonDirPath, 'blocker');
    const recoveryDir = join(tmpDir, 'recovery-snaps');
    const settled = await Promise.allSettled([
      saveSnapshotPngAsync({
        pngBase64: largePngBase64,
        displayName: 'before_fail.scad',
        snapshotDir: recoveryDir,
      }),
      saveSnapshotPngAsync({
        pngBase64: tinyPngBase64,
        displayName: 'mid_fail.scad',
        snapshotDir: nonDirPath,
      }),
      saveSnapshotPngAsync({
        pngBase64: tinyPngBase64,
        displayName: 'after_fail.scad',
        snapshotDir: recoveryDir,
      }),
    ]);
    assert.equal(settled[0].status, 'fulfilled');
    assert.equal(settled[1].status, 'rejected');
    if (settled[1].status === 'rejected') {
      assert.match(String(settled[1].reason), /not a directory/i);
    }
    assert.equal(settled[2].status, 'fulfilled');
    if (settled[0].status === 'fulfilled' && settled[2].status === 'fulfilled') {
      assert.equal(existsSync(settled[0].value.path), true);
      assert.equal(existsSync(settled[2].value.path), true);
    }

    // 3. Mixed symlinked ancestor alias path (realDir !== rawDir) must preserve strict arrival order
    const realParent = join(tmpDir, 'real-parent');
    mkdirSync(realParent, { recursive: true });
    const aliasParent = join(tmpDir, 'alias-parent');
    symlinkSync(realParent, aliasParent);
    const realAliasSnapDir = join(realParent, 'snaps');
    const aliasSnapDir = join(aliasParent, 'snaps');
    const aliasResults = await Promise.all([
      saveSnapshotPngAsync({
        pngBase64: largePngBase64,
        displayName: 'alias_1.scad',
        snapshotDir: aliasSnapDir,
        fifoLimit: 2,
      }),
      saveSnapshotPngAsync({
        pngBase64: tinyPngBase64,
        displayName: 'alias_2.scad',
        snapshotDir: realAliasSnapDir,
        fifoLimit: 2,
      }),
      saveSnapshotPngAsync({
        pngBase64: tinyPngBase64,
        displayName: 'alias_3.scad',
        snapshotDir: aliasSnapDir,
        fifoLimit: 2,
      }),
    ]);
    assert.equal(aliasResults[0].prunedCount, 0);
    assert.equal(aliasResults[1].prunedCount, 0);
    assert.equal(aliasResults[2].prunedCount, 1);
    assert.equal(existsSync(aliasResults[0].path), false, 'oldest aliased write #1 should be evicted');
    assert.equal(existsSync(aliasResults[1].path), true, 'aliased write #2 should remain');
    assert.equal(existsSync(aliasResults[2].path), true, 'aliased write #3 should remain');

    // 4. Strict weak ordering (transitivity), arbitrary-precision (ts, seq), uppercase .PNG, subdir/symlink skip
    const tieDir = join(tmpDir, 'tie-snaps');
    mkdirSync(tieDir, { recursive: true });
    const fixedTime = new Date(1_700_000_000_000);
    const touchFixed = (name: string): string => {
      const p = join(tieDir, name);
      writeFileSync(p, name);
      utimesSync(p, fixedTime, fixedTime);
      return p;
    };

    // Counterexample that broke non-partitioned comparators: non-matching + varying seq widths
    const nonMatchA = touchFixed('a-legacy.PNG');
    const nonMatchB = touchFixed('snap-100-15.png');
    const matchSeq2 = touchFixed('snap-100-2-x.png');
    const matchSeq10 = touchFixed('snap-100-10-x.png');
    const matchSeq9999 = touchFixed('snap-1700000000000-9999-a.png');
    const matchSeq10000 = touchFixed('snap-1700000000000-10000-b.png');
    // Timestamps above Number.MAX_SAFE_INTEGER (precision loss guard) + ts1 < ts2 with seq1 > seq2
    const bigTsOlder = touchFixed('snap-9007199254740992-0002-a.png');
    const bigTsNewer = touchFixed('snap-9007199254740993-0001-b.png');

    // Non-file entries (symlinked .png and directory named *.png) must be ignored
    const outsidePng = join(outsideDir, 'keep.png');
    writeFileSync(outsidePng, 'keep');
    symlinkSync(outsidePng, join(tieDir, '0000-sym.png'));
    const subdirPng = join(tieDir, '0000-dir.png');
    mkdirSync(subdirPng, { recursive: true });

    // Step-by-step eviction proves exact total order:
    // non-matching ASCII ('a-legacy.PNG' < 'snap-100-15.png')
    // < matching numeric (100/2 < 100/10 < 1700000000000/9999 < 1700000000000/10000 < 9007199254740992/2 < 9007199254740993/1)
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 7), 1);
    assert.equal(existsSync(nonMatchA), false, 'non-matching ASCII oldest a-legacy.PNG evicted 1st');
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 6), 1);
    assert.equal(existsSync(nonMatchB), false, 'non-matching snap-100-15.png evicted 2nd');
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 5), 1);
    assert.equal(existsSync(matchSeq2), false, 'snap-100-2-x.png evicted 3rd (before seq 10)');
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 4), 1);
    assert.equal(existsSync(matchSeq10), false, 'snap-100-10-x.png evicted 4th');
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 3), 1);
    assert.equal(existsSync(matchSeq9999), false, 'seq 9999 evicted 5th (before seq 10000)');
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 2.9), 1); // fractional limit floors to 2
    assert.equal(existsSync(matchSeq10000), false, 'seq 10000 evicted 6th');
    assert.equal(existsSync(bigTsOlder), true);
    assert.equal(existsSync(bigTsNewer), true);
    assert.equal(readFileSync(outsidePng, 'utf8'), 'keep');
    assert.equal(existsSync(subdirPng), true);

    // Sync pruneSnapshotDirFifo must also preserve exact >MAX_SAFE_INTEGER ordering
    const syncPruned = pruneSnapshotDirFifo(tieDir, 1);
    assert.equal(syncPruned, 1);
    assert.equal(existsSync(bigTsOlder), false, '9007199254740992 should be evicted before 9007199254740993');
    assert.equal(existsSync(bigTsNewer), true, '9007199254740993 should remain');

    // 5. pruneSnapshotDirFifoAsync edge cases: ENOENT, invalid limits, and non-ENOENT propagation
    assert.equal(await pruneSnapshotDirFifoAsync(join(tmpDir, 'does-not-exist'), 5), 0);
    assert.equal(pruneSnapshotDirFifo(join(tmpDir, 'does-not-exist'), 5), 0);
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, 0), 0);
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, -5), 0);
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, Number.NaN), 0);
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, Number.POSITIVE_INFINITY), 0);
    assert.equal(await pruneSnapshotDirFifoAsync(tieDir, Number.NEGATIVE_INFINITY), 0);
    await assert.rejects(
      () => pruneSnapshotDirFifoAsync(nonDirPath, 5),
      (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code === 'ENOTDIR'
    );
    assert.throws(
      () => pruneSnapshotDirFifo(nonDirPath, 5),
      (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code === 'ENOTDIR'
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Tri-reviewer hardening: M1 export non-self-auth, M3 history symlink rejection, M7 atomic symlink guard, M12 lock owner token', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-m1-m3-m7-m12-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-m-outside-'));
  const prevPluginRoot = process.env.PLUGIN_ROOT;
  try {
    process.env.PLUGIN_ROOT = PLUGIN_DIR;
    // M7: writeFileAtomic / writeFileAtomicAsync reject symlink target even without matchedRealRoot
    const outsideTarget = join(outsideDir, 'precious.txt');
    writeFileSync(outsideTarget, 'UNTOUCHED', 'utf8');
    const symDest = join(tmpDir, 'sym-dest.txt');
    symlinkSync(outsideTarget, symDest);
    assert.throws(
      () => writeFileAtomicSafe(symDest, 'PWNED-SYNC'),
      /symlink|symbolic link/i
    );
    await assert.rejects(
      () => writeFileAtomicSafeAsync(symDest, 'PWNED-ASYNC'),
      /symlink|symbolic link/i
    );
    assert.equal(readFileSync(outsideTarget, 'utf8'), 'UNTOUCHED');

    // M3: symlinked .openscad_history is rejected by IterationStore, ensureWorkspaceGitRepoAsync, and ServerContext
    const wsDir = join(tmpDir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const symHistory = join(wsDir, '.openscad_history');
    symlinkSync(outsideDir, symHistory);
    assert.throws(() => new IterationStore({ rootDir: symHistory }), /symlink|symbolic link/i);
    const gitRepoRes = await ensureWorkspaceGitRepoAsync(
      wsDir,
      new ServerLogger({ stderrMinLevel: null })
    );
    assert.equal(gitRepoRes.ok, false, 'ensureWorkspaceGitRepoAsync must refuse symlinked .openscad_history');
    assert.equal(existsSync(join(outsideDir, 'README.md')), false, 'README.md must not be written through symlink');
    const defaultStore = new IterationStore({ rootDir: join(tmpDir, 'default-store') });
    const ctx = createServerContext({
      logger: new ServerLogger({ stderrMinLevel: null }),
      iterationStore: defaultStore,
    });
    const resolvedHandle = await ctx.resolveIterationStoreForModelAsync({ workspaceRoot: wsDir });
    assert.equal(
      resolvedHandle.isWorkspaceHistory,
      false,
      'resolveIterationStoreForModelAsync must not mount symlinked .openscad_history as workspace store'
    );
    assert.equal(resolvedHandle.store, defaultStore);

    // M1: evaluateScadExport with registerAuthorizedProject: false does NOT authorize workspace for overwrite: true,
    // and render_scad({ action: 'export', overwrite: false }) -> overwrite: true cannot self-authorize either.
    const wsOk = join(tmpDir, 'ws-ok');
    mkdirSync(wsOk, { recursive: true });
    const scadFile = join(wsOk, 'part.scad');
    writeFileSync(scadFile, 'cube(5);\n', 'utf8');
    const realScad = realpathSync(scadFile);
    const expDirect = await evaluateScadExport({
      filePath: realScad,
      format: 'off',
      backend: 'manifold',
      overrides: {},
      registerAuthorizedProject: false,
      serverContext: ctx,
    });
    assert.equal(expDirect.isError, false);
    assert.equal(
      ctx.authorizedProjects.hasPath(realScad),
      false,
      'export with registerAuthorizedProject: false must not self-authorize the workspace'
    );

    // Record part.scad in defaultStore ONLY (still NOT in ctx.authorizedProjects), then test two-step renderActions bypass
    const existingPartOff = join(wsOk, 'part_v1.off');
    writeFileSync(existingPartOff, 'EXISTING-OFF', 'utf8');
    const { modelKey: partKey } = computeModelKey({ filePath: realScad });
    await defaultStore.recordIterationAsync({
      filePath: realScad,
      displayName: 'part.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'd'.repeat(64),
      entryFile: 'part.scad',
      sourceCode: 'cube(5);\n',
      files: [{ path: 'part.scad', content: 'cube(5);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });
    const m1Out = new CaptureWritable();
    const m1Transport = new JsonRpcTransport({ output: m1Out as unknown as Writable });
    await dispatchRenderScadAction(
      { transport: m1Transport, id: 201, serverContext: ctx },
      { action: 'export', modelKey: partKey, exportFormat: 'off', overwrite: false }
    );
    assert.equal(
      ctx.authorizedProjects.hasPath(realScad),
      false,
      'render_scad export(overwrite: false) must not self-authorize the workspace'
    );
    await dispatchRenderScadAction(
      { transport: m1Transport, id: 202, serverContext: ctx },
      { action: 'export', modelKey: partKey, exportFormat: 'off', overwrite: true }
    );
    const m1OverwriteResp = m1Out.messages().find((m) => m.id === 202)?.result as {
      isError?: boolean;
      structuredContent?: { error?: string };
    };
    assert.equal(m1OverwriteResp?.isError, true);
    assert.match(m1OverwriteResp?.structuredContent?.error ?? '', /authorized workspace session/i);
    assert.equal(readFileSync(existingPartOff, 'utf8'), 'EXISTING-OFF');
    m1Transport.dispose();

    // M12: advisory lock writes cryptographic token and never unlinks a reclaimed lock owned by another token
    const lockPath = join(tmpDir, 'test.lock');
    await withAdvisoryFileLockAsync(lockPath, async () => {
      const content = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        pid?: number;
        token?: string;
      };
      assert.equal(content.pid, process.pid);
      assert.ok(typeof content.token === 'string' && content.token.length >= 16);
      // Simulate another holder taking over the lock file
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'different-owner-token' }),
        'utf8'
      );
    });
    assert.equal(
      existsSync(lockPath),
      true,
      'lock release must not unlink a lock file whose owner token changed'
    );
    rmSync(lockPath, { force: true });
  } finally {
    if (prevPluginRoot === undefined) delete process.env.PLUGIN_ROOT;
    else process.env.PLUGIN_ROOT = prevPluginRoot;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Tri-reviewer hardening: M11/M5 standalone HTML strict marker & $-replacement safety, M8 null-origin post-pin rejection, M9 id:null & view_scad_file object', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-m5-m8-m9-'));
  const prevPluginRoot = process.env.PLUGIN_ROOT;
  try {
    process.env.PLUGIN_ROOT = PLUGIN_DIR;
    clearViewerHtmlCache();
    const viewerHtmlPath = join(PLUGIN_DIR, 'scripts', 'viewer.html');
    const loadBuiltViewerHtml = () => getViewerHtml(viewerHtmlPath);
    // M11: Existing HTML containing only old weak marker "OpenSCAD 3D Preview" (not __OPENSCAD_PRELOADED_PAYLOAD__) must NOT be overwritten
    const foreignHtml = join(tmpDir, 'foreign.preview.html');
    writeFileSync(
      foreignHtml,
      '<!DOCTYPE html><html><head><title>OpenSCAD 3D Preview Notes</title></head><body>Keep me</body></html>',
      'utf8'
    );
    assert.throws(
      () =>
        writeStandalonePreviewHtml(
          { ok: true, mode: '3d', displayName: 'x.scad', sourceCode: 'cube(1);' },
          'x.scad',
          foreignHtml,
          tmpDir,
          loadBuiltViewerHtml
        ),
      /non-OpenSCAD preview|refusing to overwrite/i
    );
    await assert.rejects(
      () =>
        writeStandalonePreviewHtmlAsync(
          { ok: true, mode: '3d', displayName: 'x.scad', sourceCode: 'cube(1);' },
          'x.scad',
          foreignHtml,
          tmpDir,
          loadBuiltViewerHtml
        ),
      /non-OpenSCAD preview|refusing to overwrite/i
    );

    // M5: Payload containing $', $$, $& must survive verbatim without String.prototype.replace expansion
    const dollarCode = 'label = "price $100 $\' $$ $& $`"; cube(5);';
    const outSync = join(tmpDir, 'dollar-sync.preview.html');
    const outAsync = join(tmpDir, 'dollar-async.preview.html');
    writeStandalonePreviewHtml(
      { ok: true, mode: '3d', displayName: 'dollar.scad', sourceCode: dollarCode },
      'dollar.scad',
      outSync,
      tmpDir,
      loadBuiltViewerHtml
    );
    await writeStandalonePreviewHtmlAsync(
      { ok: true, mode: '3d', displayName: 'dollar.scad', sourceCode: dollarCode },
      'dollar.scad',
      outAsync,
      tmpDir,
      loadBuiltViewerHtml
    );
    for (const f of [outSync, outAsync]) {
      const html = readFileSync(f, 'utf8');
      assert.ok(html.includes('price $100'), `expected literal dollar payload in ${f}`);
      assert.ok(html.includes("price $100 $' $$ $\\u0026 $`"), `expected unexpanded $-sequences in ${f}`);
      assert.equal((html.match(/<\/body>/g) ?? []).length, 1, `expected single </body> tag in ${f}`);
    }

    // M8: viewerRpc rejects 'null' and '' origins once pinnedOrigin is established
    const listeners = new Set<(event: MessageEvent<ViewerRpcMessage>) => void>();
    const posted: Array<{ message: ViewerRpcMessage; targetOrigin: string }> = [];
    const fakeParent = {
      postMessage(message: unknown, targetOrigin: string) {
        posted.push({ message: message as ViewerRpcMessage, targetOrigin });
      },
    };
    const fakeWindow: ViewerRpcWindowLike = {
      parent: fakeParent,
      addEventListener(_type, listener) {
        listeners.add(listener);
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener);
      },
    };
    const notifs: string[] = [];
    const client = createViewerRpcClient({
      hostWindow: fakeWindow,
      onNotification: (method) => notifs.push(method),
    });
    const initP = client.request('ui/initialize', {});
    for (const l of listeners) {
      l({
        source: fakeParent,
        origin: 'https://antigravity.local',
        data: { jsonrpc: '2.0', id: posted[0].message.id, result: {} },
      } as unknown as MessageEvent<ViewerRpcMessage>);
    }
    await initP;
    for (const spoofOrigin of ['null', '']) {
      for (const l of listeners) {
        l({
          source: fakeParent,
          origin: spoofOrigin,
          data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {} },
        } as unknown as MessageEvent<ViewerRpcMessage>);
      }
    }
    assert.equal(notifs.length, 0, 'post-pin null/empty origin notifications must be rejected');
    client.dispose();

    // M9: parseJsonRpcLine rejects id: null with -32600, and view_scad_file returns structuredContent: {}
    const nullIdParsed = parseJsonRpcLine('{"jsonrpc":"2.0","id":null,"method":"ping"}');
    assert.equal(nullIdParsed.kind, 'error');
    if (nullIdParsed.kind === 'error') {
      assert.equal(nullIdParsed.code, JSONRPC_INVALID_REQUEST);
    }

    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const ctx = createServerContext({
      logger: new ServerLogger({ stderrMinLevel: null }),
      iterationStore: new IterationStore({ rootDir: join(tmpDir, 'store-m9') }),
    });
    const handler = createMcpServerHandler({ transport, serverContext: ctx });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    await handler.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'view_scad_file', arguments: {} },
    });
    const viewResp = out.messages().find((m) => m.id === 2)?.result as {
      structuredContent?: unknown;
    };
    assert.deepEqual(viewResp?.structuredContent, {});
    transport.dispose();
  } finally {
    clearViewerHtmlCache();
    if (prevPluginRoot === undefined) delete process.env.PLUGIN_ROOT;
    else process.env.PLUGIN_ROOT = prevPluginRoot;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tri-reviewer hardening: M10 pin.uid sanitization, M16 pin consumption safety, M17 chunk pause & notification eviction', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-m10-m16-m17-'));
  try {
    // M10 & M16: pin.uid sanitizes selector-injection characters, and pins stay active until an ok iteration commits
    const store = new IterationStore({ rootDir: join(tmpDir, 'iter-store') });
    const { modelKey } = computeModelKey({ displayName: 'pin_test.scad' });
    const saved = store.savePins(modelKey, [
      {
        uid: 'pin"][onclick="alert(1)',
        number: 1,
        point: [1, 2, 3],
        normal: [0, 0, 1],
        faceLabel: 'Top',
        note: 'bad uid',
        priorTurn: false,
      },
      {
        uid: 'pin_valid-123',
        number: 2,
        point: [4, 5, 6],
        normal: [0, 0, 1],
        faceLabel: 'Top',
        note: 'good uid',
        priorTurn: false,
      },
    ]);
    assert.equal(saved.length, 2);
    assert.equal(saved[0].uid, 'pin_1', 'unsafe pin.uid must be replaced with a safe fallback identifier');
    assert.equal(saved[1].uid, 'pin_valid-123');

    // Error iteration must NOT consume active pins
    await store.recordIterationAsync({
      displayName: 'pin_test.scad',
      trigger: 'llm',
      status: 'error',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'e'.repeat(64),
      entryFile: 'pin_test.scad',
      sourceCode: 'broken(',
      files: [{ path: 'pin_test.scad', content: 'broken(', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      errorSummary: 'syntax error',
    });
    assert.equal(
      store.getPins(modelKey).filter((p) => !p.priorTurn).length,
      2,
      'failed iteration must not consume active pins'
    );

    // After recordIterationAsync succeeds with status: ok, active pins are attached and transitioned to priorTurn
    const rec = await store.recordIterationAsync({
      displayName: 'pin_test.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'pin_test.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'pin_test.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });
    assert.equal(rec.iteration.triggeringPinCount, 2);
    assert.equal(
      store.getPins(modelKey).filter((p) => !p.priorTurn).length,
      0,
      'successful iteration must mark consumed pins as priorTurn'
    );

    // M17a: createBoundedLineReader respects pause() mid-chunk and resumes remainder on resume()
    const input = new PassThrough();
    const received: string[] = [];
    let readerRef: ReturnType<typeof createBoundedLineReader> | null = null;
    readerRef = createBoundedLineReader(input as unknown as Readable, {
      onLine: (line) => {
        received.push(line);
        if (received.length === 1) {
          readerRef?.pause();
        }
      },
      onOversizedLine: () => {},
      onClose: () => {},
    });
    input.write('line-one\nline-two\nline-three\n');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(received, ['line-one'], 'pause() inside onLine must halt remainder of same chunk');
    readerRef.resume();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(received, ['line-one', 'line-two', 'line-three']);
    readerRef.close();

    // M17b: JsonRpcTransport prioritizes RPC responses by evicting oldest queued notification first
    const bpOut = new CaptureWritable();
    bpOut.returnFalseOnWrite = true;
    const transport = new JsonRpcTransport({
      output: bpOut as unknown as Writable,
      maxQueuedWrites: 2,
    });
    // First write triggers backpressure (consumes the direct write slot, sets waitingForDrain=true)
    transport.sendNotification('notifications/message', { seq: 0 });
    // Queue fills with 2 notifications
    transport.sendNotification('notifications/message', { seq: 1 });
    transport.sendNotification('notifications/message', { seq: 2 });
    // Now send an RPC response — it MUST evict notification seq=1 instead of dropping the response!
    transport.send({ jsonrpc: '2.0', id: 42, result: { ok: true } });
    bpOut.returnFalseOnWrite = false;
    bpOut.emit('drain');
    const sent = bpOut.messages();
    assert.ok(
      sent.some((m) => m.id === 42),
      'RPC response must be preserved by evicting oldest queued notification'
    );
    assert.equal(
      sent.some((m) => (m.params as { seq?: number } | undefined)?.seq === 1),
      false,
      'oldest queued notification (seq=1) should have been evicted'
    );
    transport.dispose();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
