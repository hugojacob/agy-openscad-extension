// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  ensureOwnedPrivateDirAsync,
  ensureOwnedPrivateDirSync,
  isAtomicLockPidDead,
  withAdvisoryFileLockAsync,
} from '../src/mcp-app/atomicFs.ts';
import { IterationStore, computeModelKey } from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import { AuthorizedProjectRegistry } from '../src/mcp-app/pathSecurity.ts';
import { RENDER_SCAD_ACTION_REQUIRED_FIELDS } from '../src/mcp-app/protocolValidation.ts';
import { dispatchRenderScadAction } from '../src/mcp-app/renderActions.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import {
  escapeJsonForScriptTag,
  writeStandalonePreviewHtml,
} from '../src/mcp-app/standaloneHtml.ts';
import { HEALTH_RESOURCE_URI, MCP_TOOLS } from '../src/mcp-app/toolsSchema.ts';
import {
  JsonRpcTransport,
  MAX_JSONRPC_BATCH_SIZE,
  createBoundedLineReader,
  parseJsonRpcFrame,
} from '../src/mcp-app/transport.ts';
import {
  clearWorkspaceDepsCaches,
  collectExternalLibraryFilesAsync,
  discoverLibraryRootsAsync,
} from '../src/mcp-app/workspaceDeps.ts';
import { WorkspaceHistoryIndex } from '../src/mcp-app/workspaceHistoryGit.ts';
import { formatKeptMeasurementLabel, type KeptMeasurement } from '../src/shared/cadMeasure.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

class CaptureWritable extends Writable {
  chunks: string[] = [];
  returnFalseOnWrite = false;

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    callback();
  }

  override write(chunk: unknown, ...args: unknown[]): boolean {
    const str = typeof chunk === 'string' ? chunk : String(chunk);
    this.chunks.push(str);
    const cb = args.find((a) => typeof a === 'function') as (() => void) | undefined;
    if (cb) cb();
    return !this.returnFalseOnWrite;
  }

  messages(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

/**
 * Builds a minimal synthetic ZIP buffer containing a single Central Directory entry + EOCD
 * for behavioral verification of scripts/fetch-wasm.mjs's binary ZIP inspector.
 */
function buildSyntheticZip(entryName: string, uncompressedSize: number, posixMode: number): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0); // Central Directory signature
  cd.writeUInt16LE(0x031e, 4); // Version made by: Unix
  cd.writeUInt32LE(uncompressedSize >>> 0, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(((posixMode & 0xffff) << 16) >>> 0, 38);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(1, 8); // Disk entries
  eocd.writeUInt16LE(1, 10); // Total entries
  eocd.writeUInt32LE(cd.length, 12); // Central Directory size
  eocd.writeUInt32LE(0, 16); // Central Directory offset
  return Buffer.concat([cd, eocd]);
}

test('P100-1 & P100-2: manifest.json workspace containment and workspaceDeps symlink/size hardening', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'openscad-p100-sec-'));
  try {
    const wsDir = join(tmpRoot, 'workspace');
    const outsideDir = join(tmpRoot, 'outside');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideScad = join(wsDir, 'inside.scad');
    const outsideScad = join(outsideDir, 'secret.scad');
    writeFileSync(insideScad, 'cube(5);\n', 'utf8');
    writeFileSync(outsideScad, 'cube(9);\n', 'utf8');

    const realWsDir = realpathSync(wsDir);
    const realInsideScad = realpathSync(insideScad);
    const realOutsideScad = realpathSync(outsideScad);
    const insideKey = computeModelKey({ filePath: realInsideScad }).modelKey;
    const outsideKey = computeModelKey({ filePath: realOutsideScad }).modelKey;

    // Seed a poisoned manifest.json inside wsDir/.openscad_history/<outsideKey>/ claiming filePath = outsideScad
    const histRoot = join(realWsDir, '.openscad_history');
    const wsStore = new IterationStore({
      rootDir: histRoot,
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    await wsStore.recordIterationAsync({
      displayName: 'secret.scad',
      filePath: realOutsideScad,
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '1'.repeat(64),
      entryFile: 'secret.scad',
      sourceCode: 'cube(9);\n',
      files: [{ path: 'secret.scad', content: 'cube(9);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });
    await wsStore.recordIterationAsync({
      displayName: 'inside.scad',
      filePath: realInsideScad,
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: '2'.repeat(64),
      entryFile: 'inside.scad',
      sourceCode: 'cube(5);\n',
      files: [{ path: 'inside.scad', content: 'cube(5);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });

    const fallbackRoot = join(tmpRoot, 'fallback-iters');
    const wsIndex = new WorkspaceHistoryIndex(fallbackRoot);
    wsIndex.register(outsideKey, realWsDir, realOutsideScad);
    wsIndex.register(insideKey, realWsDir, realInsideScad);

    const ctx = createServerContext({
      iterationStore: new IterationStore({ rootDir: fallbackRoot }),
      authorizedProjects: new AuthorizedProjectRegistry(10),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    assert.equal(
      ctx.resolveAuthorizedEntryPath(outsideKey),
      undefined,
      'poisoned workspace manifest/index filePath escaping workspaceRoot must be rejected'
    );
    assert.equal(
      await ctx.resolveAuthorizedEntryPathAsync(outsideKey),
      undefined,
      'async resolveAuthorizedEntryPathAsync must reject poisoned outside filePath'
    );
    assert.equal(
      ctx.resolveAuthorizedEntryPath(insideKey),
      realInsideScad,
      'in-workspace manifest/index filePath must resolve cleanly'
    );
    assert.equal(
      await ctx.resolveAuthorizedEntryPathAsync(insideKey),
      realInsideScad,
      'async resolveAuthorizedEntryPathAsync must resolve valid in-workspace filePath'
    );

    // P100-2: symlinked workspace libraries/ pointing outside workspace must be rejected
    symlinkSync(outsideDir, join(wsDir, 'libraries'));
    // Symlinked .openscad-libs.json must be rejected
    const outsideCfg = join(outsideDir, 'evil-libs.json');
    writeFileSync(outsideCfg, JSON.stringify({ paths: [outsideDir] }), 'utf8');
    symlinkSync(outsideCfg, join(wsDir, '.openscad-libs.json'));

    clearWorkspaceDepsCaches();
    const logger = new ServerLogger({ stderrMinLevel: null });
    const roots = await discoverLibraryRootsAsync(wsDir, {
      includeOsDefaults: false,
      logger,
    });
    assert.equal(
      roots.some((r) => r.path === realpathSync(outsideDir)),
      false,
      'symlinked libraries/ and symlinked .openscad-libs.json escaping workspace must be rejected'
    );

    // Oversized (>64 KiB) .openscad-libs.json must be rejected
    const wsDir2 = join(tmpRoot, 'workspace2');
    mkdirSync(join(wsDir2, 'local-lib'), { recursive: true });
    const hugeCfg = JSON.stringify({
      paths: ['./local-lib'],
      padding: 'x'.repeat(70 * 1024),
    });
    writeFileSync(join(wsDir2, '.openscad-libs.json'), hugeCfg, 'utf8');
    const roots2 = await discoverLibraryRootsAsync(wsDir2, {
      includeOsDefaults: false,
      logger,
    });
    assert.equal(
      roots2.some((r) => r.source === 'config'),
      false,
      'oversized >64 KiB .openscad-libs.json must be ignored'
    );

    // Explicitly passed forbidden roots must be filtered by collectExternalLibraryFilesAsync
    const extRes = await collectExternalLibraryFilesAsync(
      [{ path: 'main.scad', content: 'include <passwd>\n', encoding: 'utf8' }],
      wsDir2,
      {
        roots: [{ path: '/etc', source: 'env' }],
        includeOsDefaults: false,
        logger,
      }
    );
    assert.equal(extRes.libraryFiles.length, 0, 'forbidden explicit roots like /etc must be rejected');
  } finally {
    clearWorkspaceDepsCaches();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P100-3, P100-4, AUDIT-D1 & AUDIT-D6: JSON-RPC batch framing, slot-weighted batch concurrency, invalid notification suppression, and EOF-while-paused drain', async () => {
  // 1. parseJsonRpcFrame batch support gated by allowBatch + MAX_JSONRPC_BATCH_SIZE
  const batchLine = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'ping', params: {} },
  ]);
  const allowedBatch = parseJsonRpcFrame(batchLine, { allowBatch: true });
  assert.equal(allowedBatch.kind, 'batch');
  if (allowedBatch.kind === 'batch') {
    assert.equal(allowedBatch.items.length, 2);
  }

  const disallowedBatch = parseJsonRpcFrame(batchLine, { allowBatch: false });
  assert.equal(disallowedBatch.kind, 'error');
  if (disallowedBatch.kind === 'error') {
    assert.equal(disallowedBatch.code, -32600);
  }

  const emptyBatch = parseJsonRpcFrame('[]', { allowBatch: true });
  assert.equal(emptyBatch.kind, 'error');

  const oversizedBatch = parseJsonRpcFrame(
    JSON.stringify(
      Array.from({ length: MAX_JSONRPC_BATCH_SIZE + 1 }, (_, i) => ({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'ping',
      }))
    ),
    { allowBatch: true }
  );
  assert.equal(oversizedBatch.kind, 'error');
  if (oversizedBatch.kind === 'error') {
    assert.equal(oversizedBatch.code, -32600);
  }

  // 2. Notification with invalid params sets suppressReply: true (JSON-RPC 2.0 §4.1)
  const badNotif = parseJsonRpcFrame(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: 'not-an-object' }),
    { allowBatch: false }
  );
  assert.equal(badNotif.kind, 'error');
  if (badNotif.kind === 'error') {
    assert.equal(badNotif.suppressReply, true);
  }

  // 3. BoundedLineReader drains buffered lines on EOF while paused before firing onClose
  const pass = new PassThrough();
  const receivedLines: string[] = [];
  let closed = 0;
  const reader = createBoundedLineReader(pass, {
    maxLineBytes: 1024,
    onLine: (l) => receivedLines.push(l),
    onOversizedLine: () => {},
    onClose: () => {
      closed++;
    },
  });
  reader.pause();
  pass.write('{"id":1}\n{"id":2}\n{"id":3}');
  pass.end();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(closed, 0, 'onClose must wait until paused pendingBuffers finish draining');
  assert.equal(receivedLines.length, 0);
  reader.resume();
  await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(receivedLines, ['{"id":1}', '{"id":2}', '{"id":3}']);
  assert.equal(closed, 1, 'onClose must fire once after buffered lines drain');
  reader.close();

  // 4. JsonRpcTransport sendBatch emits single JSON array and slot-weighted trackRequest enforces maxConcurrent
  const out = new CaptureWritable();
  const droppedCalls: Array<{
    kind: 'response' | 'notification';
    queuedWrites: number;
    queuedBytes: number;
  }> = [];
  const transport = new JsonRpcTransport({
    output: out as unknown as Writable,
    maxConcurrent: 32,
    maxQueuedWrites: 4,
    maxReservedResponseWrites: 4,
    onDrop: (info) => droppedCalls.push(info),
  });
  transport.sendBatch([
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
  const parsedBatchOut = JSON.parse(out.chunks.join('').trim()) as unknown[];
  assert.equal(Array.isArray(parsedBatchOut), true);
  assert.equal(parsedBatchOut.length, 2);

  let releaseBatch!: () => void;
  const pendingBatch = new Promise<void>((r) => {
    releaseBatch = r;
  });
  transport.trackRequest(pendingBatch, 20);
  assert.equal(transport.inFlightCount, 20);
  assert.equal(transport.canAcceptRequest(12), true);
  assert.equal(transport.canAcceptRequest(13), false, 'slot-weighted batch tracking must prevent maxConcurrent bypass');
  releaseBatch();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(transport.inFlightCount, 0);

  const stats = transport.getStats();
  assert.equal(stats.droppedResponses, 0);
  assert.equal(transport.canAcceptRequest(), true);
  assert.equal(droppedCalls.length, 0);
  transport.dispose();
});

test('P100-5 & P100-8: dead-PID reclaim mutex, owned private dir 0o700 tightening & symlink rejection, and standaloneHtml U+2028/U+2029 escaping', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'openscad-p100-fs-'));
  try {
    // 1. Dead PID reclaim of stale .reclaim mutex inside withAdvisoryFileLockAsync
    const lockPath = join(tmpRoot, 'model.lock');
    const staleReclaim = `${lockPath}.reclaim`;
    const deadPid = 99999999;
    assert.equal(isAtomicLockPidDead(deadPid), true);
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'dead-main', ts: 1 }), 'utf8');
    writeFileSync(staleReclaim, JSON.stringify({ pid: deadPid, token: 'dead-reclaim', ts: 1 }), 'utf8');

    let ran = false;
    await withAdvisoryFileLockAsync(
      lockPath,
      async () => {
        ran = true;
      },
      { staleMs: 10, timeoutMs: 2000 }
    );
    assert.equal(ran, true, 'withAdvisoryFileLockAsync must reclaim stale lock even with stale dead-PID .reclaim mutex');
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(staleReclaim), false);

    // 2. ensureOwnedPrivateDirSync/Async tighten wide perms to 0o700 and reject symlinks
    const looseDir = join(tmpRoot, 'loose-private');
    mkdirSync(looseDir, { recursive: true, mode: 0o755 });
    chmodSync(looseDir, 0o755);
    ensureOwnedPrivateDirSync(looseDir, 'loose dir');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(looseDir).mode & 0o077, 0, 'ensureOwnedPrivateDirSync must tighten wide mode to 0o700');
    }

    const targetDir = join(tmpRoot, 'real-target');
    mkdirSync(targetDir, { recursive: true });
    const symlinkDir = join(tmpRoot, 'sym-private');
    symlinkSync(targetDir, symlinkDir);
    assert.throws(() => ensureOwnedPrivateDirSync(symlinkDir, 'test dir'), /symlink/i);
    await assert.rejects(() => ensureOwnedPrivateDirAsync(symlinkDir, 'test dir'), /symlink/i);

    // 3. standaloneHtml escapes U+2028 / U+2029 and throws when template has no injection markers
    const escaped = escapeJsonForScriptTag(JSON.stringify({ note: 'line\u2028sep\u2029end' }));
    assert.equal(escaped.includes('\u2028'), false);
    assert.equal(escaped.includes('\u2029'), false);
    assert.ok(escaped.includes('\\u2028') && escaped.includes('\\u2029'));
    assert.throws(
      () =>
        writeStandalonePreviewHtml(
          { ok: true },
          'broken.scad',
          join(tmpRoot, 'broken.preview.html'),
          tmpRoot,
          () => '<html><p>no script or body close</p></html>'
        ),
      /script|body|marker/i
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P100-6: IterationStore markPinsConsumed preserves unconsumed live pins and clearModelAsync serializes under .manifest.lock', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'openscad-p100-pins-'));
  try {
    const store = new IterationStore({ rootDir: join(tmpRoot, 'iters') });
    const modelKey = computeModelKey({ displayName: 'pins.scad' }).modelKey;

    await store.savePinsAsync(modelKey, [
      {
        uid: 'pin_1',
        number: 1,
        point: [1, 2, 3],
        normal: [0, 0, 1],
        faceLabel: 'top',
        note: 'updated note text',
        priorTurn: false,
      },
    ]);

    // Explicit triggeringPins snapshot does NOT auto-consume newer live pin edits
    await store.recordIterationAsync({
      displayName: 'pins.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'pins.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'pins.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
      triggeringPins: [
        {
          uid: 'pin_1',
          number: 1,
          point: [1, 2, 3],
          normal: [0, 0, 1],
          faceLabel: 'top',
          boundsOffsets: null,
          note: 'old note text',
          priorTurn: false,
        },
      ],
    });

    const afterExplicit = await store.getPinsAsync(modelKey);
    assert.equal(afterExplicit.length, 1);
    assert.equal(afterExplicit[0].note, 'updated note text');
    assert.equal(afterExplicit[0].priorTurn, false, 'unedited live pin must stay active when explicit snapshot provided');

    // Recording without explicit triggeringPins snapshots active pins, verifies content signature under lock, and marks them priorTurn
    await store.recordIterationAsync({
      displayName: 'pins.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'b'.repeat(64),
      entryFile: 'pins.scad',
      sourceCode: 'cube(12);\n',
      files: [{ path: 'pins.scad', content: 'cube(12);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });

    const afterMatch = await store.getPinsAsync(modelKey);
    assert.equal(afterMatch[0].priorTurn, true, 'matching active pin content must be marked priorTurn under .manifest.lock');

    // clearModelAsync acquires .manifest.lock and cleans up modelDir cleanly
    const cleared = await store.clearModelAsync(modelKey);
    assert.equal(cleared, true);
    assert.equal((await store.listIterationsAsync(modelKey)).length, 0);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUDIT-D2, AUDIT-D3 & AUDIT-D7: action-discriminated allOf schema, workspace mutation session auth, and openscad://runtime/health resource', async () => {
  // 1. AUDIT-D2: render_scad.inputSchema.allOf matches RENDER_SCAD_ACTION_REQUIRED_FIELDS
  const renderTool = MCP_TOOLS.find((t) => t.name === 'render_scad');
  assert.ok(renderTool);
  const allOf = renderTool.inputSchema.allOf ?? [];
  assert.equal(allOf.length, Object.keys(RENDER_SCAD_ACTION_REQUIRED_FIELDS).length);
  for (const [action, required] of Object.entries(RENDER_SCAD_ACTION_REQUIRED_FIELDS)) {
    const branch = allOf.find((b) => {
      const actionSchema = b.if?.properties?.action as { const?: string; enum?: string[] } | undefined;
      return actionSchema?.const === action || actionSchema?.enum?.[0] === action;
    });
    assert.ok(branch, `render_scad inputSchema.allOf must include action=${action}`);
    assert.deepEqual(branch.then.required, required);
  }

  // 2. AUDIT-D7: resources/list exposes openscad://runtime/health and resources/read leaks ZERO host paths
  const tmpRoot = mkdtempSync(join(tmpdir(), 'openscad-p100-health-'));
  try {
    const wsDir = join(tmpRoot, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const scadPath = join(wsDir, 'box.scad');
    writeFileSync(scadPath, 'cube(10);\n', 'utf8');

    const iterStore = new IterationStore({ rootDir: join(tmpRoot, 'iters') });
    const ctx = createServerContext({
      iterationStore: iterStore,
      authorizedProjects: new AuthorizedProjectRegistry(10),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const handler = createMcpServerHandler({
      transport,
      serverContext: ctx,
      getViewerHtmlFn: () => '<html><body>ok</body></html>',
    });

    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/list',
      params: {},
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: HEALTH_RESOURCE_URI },
    });

    const msgs = out.messages();
    const listRes = msgs.find((m) => m.id === 2)?.result as { resources: Array<{ uri: string }> };
    assert.ok(listRes.resources.some((r) => r.uri === HEALTH_RESOURCE_URI));

    const healthRes = msgs.find((m) => m.id === 3)?.result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
    assert.equal(healthRes.contents.length, 1);
    assert.equal(healthRes.contents[0].mimeType, 'application/json');
    const healthText = healthRes.contents[0].text;
    assert.equal(healthText.includes(tmpRoot), false, 'health resource must never leak temp/workspace paths');
    assert.equal(healthText.includes('/home/'), false, 'health resource must never leak home paths');
    const healthJson = JSON.parse(healthText) as {
      server: { name: string; uptimeMs: number; lifecycleState: string };
      transport: { queuedWrites: number };
      caches: { gitRefBundleCache: { bundleEntries: number; fileEntries: number } };
    };
    assert.equal(healthJson.server.name, 'openscad-preview');
    assert.equal(healthJson.server.lifecycleState, 'initialized');
    assert.equal(typeof healthJson.server.uptimeMs, 'number');
    assert.equal(typeof healthJson.transport.queuedWrites, 'number');
    assert.equal(typeof healthJson.caches.gitRefBundleCache.bundleEntries, 'number');
    assert.equal(typeof healthJson.caches.gitRefBundleCache.fileEntries, 'number');

    // 3. AUDIT-D3: workspace-backed save_pins, clear_iterations, migrate_history_metadata, and export require session auth
    const realScad = realpathSync(scadPath);
    const modelKey = computeModelKey({ filePath: realScad }).modelKey;
    await iterStore.recordIterationAsync({
      displayName: 'box.scad',
      filePath: realScad,
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'c'.repeat(64),
      entryFile: 'box.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'box.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });

    const actionChecks: Array<{ id: number; args: Record<string, unknown> }> = [
      { id: 10, args: { action: 'save_pins', modelKey, pins: [] } },
      { id: 11, args: { action: 'clear_iterations', modelKey } },
      { id: 12, args: { action: 'migrate_history_metadata', modelKey } },
      { id: 13, args: { action: 'export', modelKey, exportFormat: 'off', overwrite: false } },
    ];
    for (const chk of actionChecks) {
      await dispatchRenderScadAction({ transport, id: chk.id, serverContext: ctx }, chk.args);
      const resp = out.messages().find((m) => m.id === chk.id)?.result as {
        isError?: boolean;
        structuredContent?: { error?: string };
      };
      assert.equal(resp?.isError, true, `${String(chk.args.action)} must reject unauthorized workspace session`);
      assert.match(resp?.structuredContent?.error ?? '', /authorized workspace session/i);
    }

    // requireWorkspace: true on unauthorized workspace returns needsWorkspacePath immediately without loading bundles
    await dispatchRenderScadAction(
      { transport, id: 15, serverContext: ctx },
      { action: 'export', modelKey, exportFormat: 'stl', requireWorkspace: true, overwrite: false }
    );
    const reqWsResp = out.messages().find((m) => m.id === 15)?.result as {
      isError?: boolean;
      structuredContent?: { ok?: boolean; needsWorkspacePath?: boolean };
    };
    assert.equal(reqWsResp?.isError, false);
    assert.equal(reqWsResp?.structuredContent?.ok, false);
    assert.equal(reqWsResp?.structuredContent?.needsWorkspacePath, true);

    // Inline models remain exempt from workspace session auth for save_pins/clear_iterations
    const inlineKey = computeModelKey({ displayName: 'inline.scad' }).modelKey;
    await iterStore.recordIterationAsync({
      displayName: 'inline.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'e'.repeat(64),
      entryFile: 'inline.scad',
      sourceCode: 'cube(3);\n',
      files: [{ path: 'inline.scad', content: 'cube(3);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });
    await dispatchRenderScadAction(
      { transport, id: 14, serverContext: ctx },
      { action: 'save_pins', modelKey: inlineKey, pins: [] }
    );
    const inlineResp = out.messages().find((m) => m.id === 14)?.result as { isError?: boolean };
    assert.equal(inlineResp?.isError, false, 'inline model save_pins must remain allowed');

    transport.dispose();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P100-9 & P100-10: fetch-wasm behavioral supply-chain checks & formatKeptMeasurementLabel round-trip parity', async () => {
  // 1. Behavioral binary ZIP inspection via scripts/fetch-wasm.mjs
  const fetchWasmUrl = new URL('../scripts/fetch-wasm.mjs', import.meta.url).href;
  const fetchWasmMod = (await import(fetchWasmUrl)) as {
    inspectZipBufferBeforeExtract: (buf: Buffer) => {
      totalEntries: number;
      totalUncompressed: number;
      jsEntry: string | null;
      wasmEntry: string | null;
    };
  };
  assert.throws(
    () => fetchWasmMod.inspectZipBufferBeforeExtract(Buffer.from('not-a-zip')),
    /malformed|truncated|EOCD|End-of-Central-Directory/i
  );
  assert.throws(
    () => fetchWasmMod.inspectZipBufferBeforeExtract(buildSyntheticZip('../escape.wasm', 100, 0o100644)),
    /unsafe path entry/i
  );
  assert.throws(
    () => fetchWasmMod.inspectZipBufferBeforeExtract(buildSyntheticZip('openscad.wasm', 100, 0o120777)),
    /symlink entry/i
  );
  assert.throws(
    () =>
      fetchWasmMod.inspectZipBufferBeforeExtract(
        buildSyntheticZip('openscad.wasm', 100 * 1024 * 1024, 0o100644)
      ),
    /exceeding/i
  );
  const safeZipInfo = fetchWasmMod.inspectZipBufferBeforeExtract(
    buildSyntheticZip('openscad/openscad.wasm', 1024, 0o100644)
  );
  assert.equal(safeZipInfo.wasmEntry, 'openscad/openscad.wasm');

  // Behavioral HTTPS enforcement via subprocess invocation
  const httpProc = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'fetch-wasm.mjs'), '--force'],
    {
      env: { ...process.env, OPENSCAD_WASM_URL: 'http://127.0.0.1:1/insecure.zip', OPENSCAD_WASM_ALLOW_HTTP: '' },
      encoding: 'utf8',
    }
  );
  assert.notEqual(httpProc.status, 0, 'fetch-wasm must exit non-zero for non-HTTPS URL');
  assert.match(httpProc.stderr, /Refusing non-HTTPS WASM URL/i);

  // 2. formatKeptMeasurementLabel preserves radius, angle, wall, single-circle diameter, and plain 2-pt cleanly across mm <-> in toggles
  const radiusKm: KeptMeasurement = {
    id: 'M1',
    mode: '2pt',
    p1: [0, 0, 0],
    p2: [12.7, 0, 0],
    distance: 25.4,
    radiusMm: 12.7,
    label: 'R 12.70 mm',
    anchor: [6.35, 0, 0],
  };
  assert.equal(formatKeptMeasurementLabel(radiusKm, 'mm'), 'R 12.70 mm');
  assert.equal(formatKeptMeasurementLabel(radiusKm, 'in'), 'R 0.500 in');

  const angleKm: KeptMeasurement = {
    id: 'M2',
    mode: 'angle',
    p1: [10, 0, 0],
    p2: [0, 10, 0],
    apex: [0, 0, 0],
    distance: null,
    angleDeg: 90,
    label: '∠90.0°',
    anchor: [0, 0, 0],
  };
  assert.equal(formatKeptMeasurementLabel(angleKm, 'mm'), '∠90.0°');
  assert.equal(formatKeptMeasurementLabel(angleKm, 'in'), '∠90.0°');

  const wallKm: KeptMeasurement = {
    id: 'M3',
    mode: 'wall',
    p1: [0, 0, 0],
    p2: [2.54, 0, 0],
    distance: 2.54,
    label: 'Wall 2.54 mm',
    anchor: [1.27, 0, 0],
  };
  assert.equal(formatKeptMeasurementLabel(wallKm, 'mm'), 'Wall 2.54 mm');
  assert.equal(formatKeptMeasurementLabel(wallKm, 'in'), 'Wall 0.100 in');

  const twoPtWithCircleStart: KeptMeasurement = {
    id: 'M4',
    mode: '2pt',
    p1: [0, 0, 0],
    p2: [25.4, 0, 0],
    distance: 25.4,
    circleDiameter: 5,
    label: '25.40 mm',
    anchor: [12.7, 0, 0],
  };
  assert.equal(formatKeptMeasurementLabel(twoPtWithCircleStart, 'mm'), '25.40 mm');
  assert.equal(formatKeptMeasurementLabel(twoPtWithCircleStart, 'in'), '1.000 in');

  const singleCircleKm: KeptMeasurement = {
    id: 'M5',
    mode: '2pt',
    p1: [0, 0, 0],
    p2: null,
    distance: null,
    circleDiameter: 25.4,
    label: 'Ø25.40 mm',
    anchor: [0, 0, 0],
  };
  assert.equal(formatKeptMeasurementLabel(singleCircleKm, 'mm'), 'Ø25.40 mm');
  assert.equal(formatKeptMeasurementLabel(singleCircleKm, 'in'), 'Ø1.000 in');
});
