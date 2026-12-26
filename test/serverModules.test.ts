// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import test from 'node:test';
import {
  DeferredAssetStore,
  serverApplyDiffInlineBudget,
} from '../src/mcp-app/deferredAssets.ts';
import {
  loadGitRefBundleAsync,
  readFileAtGitRefAsync,
  resolveGitHeadSummaryAsync,
  resolveGitWorkspaceRootAsync,
} from '../src/mcp-app/gitSource.ts';
import { IterationStore, computeModelKey } from '../src/mcp-app/iterationStore.ts';
import {
  AuthorizedProjectRegistry,
  collectLocalFileBundle,
  resolveContainedTargetPath,
  writeFileAtomicSafe,
} from '../src/mcp-app/pathSecurity.ts';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  negotiateProtocolVersion,
  validateToolArguments,
} from '../src/mcp-app/protocolValidation.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import {
  clearViewerHtmlCache,
  getViewerHtml,
  writeStandalonePreviewHtml,
} from '../src/mcp-app/standaloneHtml.ts';
import { MCP_TOOLS, VIEWER_RESOURCE_URI, findToolDefinition } from '../src/mcp-app/toolsSchema.ts';
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JsonRpcTransport,
  parseJsonRpcLine,
} from '../src/mcp-app/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BUILT_SERVER = join(ROOT, 'antigravity-plugin', 'scripts', 'mcp-server.mjs');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');

class MockWritable extends EventEmitter {
  public readonly chunks: string[] = [];
  public destroyed = false;
  public writableEnded = false;
  public returnFalseOnWrite = false;
  public throwOnWrite: NodeJS.ErrnoException | null = null;

  write(chunk: string): boolean {
    if (this.throwOnWrite) {
      throw this.throwOnWrite;
    }
    this.chunks.push(chunk);
    return !this.returnFalseOnWrite;
  }

  parsedMessages(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

test('transport parseJsonRpcLine enforces JSON-RPC 2.0 -32700, -32600, and -32602', () => {
  assert.deepEqual(parseJsonRpcLine('   \t  '), { kind: 'empty' });

  const parseErr = parseJsonRpcLine('{not valid json');
  assert.equal(parseErr.kind, 'error');
  if (parseErr.kind === 'error') {
    assert.equal(parseErr.code, JSONRPC_PARSE_ERROR);
    assert.equal(parseErr.id, null);
  }

  const arrayErr = parseJsonRpcLine('[1, 2, 3]');
  assert.equal(arrayErr.kind, 'error');
  if (arrayErr.kind === 'error') {
    assert.equal(arrayErr.code, JSONRPC_INVALID_REQUEST);
  }

  const badVer = parseJsonRpcLine(JSON.stringify({ jsonrpc: '1.0', id: 42, method: 'ping' }));
  assert.equal(badVer.kind, 'error');
  if (badVer.kind === 'error') {
    assert.equal(badVer.code, JSONRPC_INVALID_REQUEST);
    assert.equal(badVer.id, 42);
  }

  const missingMethod = parseJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 'req-9' }));
  assert.equal(missingMethod.kind, 'error');
  if (missingMethod.kind === 'error') {
    assert.equal(missingMethod.code, JSONRPC_INVALID_REQUEST);
    assert.equal(missingMethod.id, 'req-9');
  }

  const badParams = parseJsonRpcLine(
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping', params: ['not-obj'] })
  );
  assert.equal(badParams.kind, 'error');
  if (badParams.kind === 'error') {
    assert.equal(badParams.code, JSONRPC_INVALID_PARAMS);
    assert.equal(badParams.id, 5);
  }

  const ok = parseJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }));
  assert.equal(ok.kind, 'request');
  if (ok.kind === 'request') {
    assert.equal(ok.request.id, 1);
    assert.equal(ok.request.method, 'ping');
  }
});

test('JsonRpcTransport handles backpressure queueing, EPIPE errors, bounded concurrency, and graceful drain', async () => {
  // 1. Backpressure queueing + drain flush
  const bpStream = new MockWritable();
  bpStream.returnFalseOnWrite = true;
  const bpTransport = new JsonRpcTransport({
    output: bpStream as unknown as Writable,
    maxConcurrent: 2,
  });

  assert.equal(bpTransport.send({ jsonrpc: '2.0', id: 1, result: { step: 1 } }), false);
  assert.equal(bpTransport.send({ jsonrpc: '2.0', id: 2, result: { step: 2 } }), false);
  assert.equal(bpTransport.queuedWriteCount, 1);
  assert.equal(bpStream.chunks.length, 1);

  const flushPromise = bpTransport.flushWrites(1000);
  bpStream.returnFalseOnWrite = false;
  bpStream.emit('drain');
  await flushPromise;

  assert.equal(bpTransport.queuedWriteCount, 0);
  const msgs = bpStream.parsedMessages();
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].id, 1);
  assert.equal(msgs[1].id, 2);

  // 2. Bounded concurrency + in-flight drain
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const p1 = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const p2 = new Promise<void>((r) => {
    releaseSecond = r;
  });
  assert.equal(bpTransport.canAcceptRequest(), true);
  bpTransport.trackRequest(p1);
  bpTransport.trackRequest(p2);
  assert.equal(bpTransport.inFlightCount, 2);
  assert.equal(bpTransport.canAcceptRequest(), false);

  let drained = false;
  const drainPromise = bpTransport.drain(1000).then(() => {
    drained = true;
  });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(drained, false);

  releaseFirst();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(bpTransport.inFlightCount, 1);
  assert.equal(bpTransport.canAcceptRequest(), true);

  releaseSecond();
  await drainPromise;
  assert.equal(drained, true);
  assert.equal(bpTransport.inFlightCount, 0);
  bpTransport.dispose();

  // 3. EPIPE resilience (async error event + synchronous write throw)
  const epipeStream = new MockWritable();
  const epipeTransport = new JsonRpcTransport({
    output: epipeStream as unknown as Writable,
  });
  const epipeErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  epipeStream.emit('error', epipeErr);
  assert.equal(epipeTransport.hadEpipe, true);
  assert.equal(epipeTransport.isClosed, true);
  assert.equal(epipeTransport.send({ jsonrpc: '2.0', id: 9, result: {} }), false);
  epipeTransport.dispose();

  const syncThrowStream = new MockWritable();
  syncThrowStream.throwOnWrite = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const syncTransport = new JsonRpcTransport({
    output: syncThrowStream as unknown as Writable,
  });
  assert.equal(syncTransport.send({ jsonrpc: '2.0', id: 10, result: {} }), false);
  assert.equal(syncTransport.hadEpipe, true);
  assert.equal(syncTransport.isClosed, true);
  syncTransport.dispose();
});

test('protocolValidation negotiates supported protocol versions and validates tool inputSchema', () => {
  assert.equal(negotiateProtocolVersion('2025-03-26'), '2025-03-26');
  assert.equal(negotiateProtocolVersion('2024-11-05'), '2024-11-05');
  assert.equal(negotiateProtocolVersion('1999-12-31'), DEFAULT_MCP_PROTOCOL_VERSION);
  assert.equal(negotiateProtocolVersion(undefined), DEFAULT_MCP_PROTOCOL_VERSION);
  assert.equal(negotiateProtocolVersion(12345), DEFAULT_MCP_PROTOCOL_VERSION);

  const exportDef = findToolDefinition('export_openscad')!;
  assert.equal(validateToolArguments(exportDef.inputSchema, { code: 'cube(5);', format: 'stl' }).ok, true);

  const badFormat = validateToolArguments(exportDef.inputSchema, { code: 'cube(5);', format: 'png' });
  assert.equal(badFormat.ok, false);
  if (!badFormat.ok) {
    assert.match(badFormat.error, /format/);
  }

  const badTimeout = validateToolArguments(exportDef.inputSchema, { timeoutMs: Number.NaN });
  assert.equal(badTimeout.ok, false);

  const viewDef = findToolDefinition('view_scad_file')!;
  const missingNested = validateToolArguments(viewDef.inputSchema, { file: { name: 'a.scad' } });
  assert.equal(missingNested.ok, false);
  if (!missingNested.ok) {
    assert.match(missingNested.error, /file\.resourceUri/);
  }

  // Long changeDescription must NOT fail validation (clamped by normalizeIterationDescription)
  const previewDef = findToolDefinition('preview_openscad')!;
  const longDesc = validateToolArguments(previewDef.inputSchema, {
    code: 'cube(5);',
    changeDescription: 'x'.repeat(350),
  });
  assert.equal(longDesc.ok, true);
});

test('pathSecurity enforces LRU AuthorizedProjectRegistry, requireProjectId, bundle byte caps, and atomic symlink-safe writes', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-pathsec-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-pathsec-out-'));
  try {
    // 1. True LRU promotion on access
    const reg = new AuthorizedProjectRegistry(2);
    const idA = reg.register('/workspace/a.scad');
    const idB = reg.register('/workspace/b.scad');
    assert.equal(reg.get(idA), '/workspace/a.scad'); // Promotes A to MRU; B is now LRU
    const idC = reg.register('/workspace/c.scad'); // Must evict B, NOT A
    assert.equal(reg.get(idA), '/workspace/a.scad');
    assert.equal(reg.get(idB), undefined);
    assert.equal(reg.get(idC), '/workspace/c.scad');

    // 2. requireProjectId refuses resolving workspace file from modelKey alone
    const storeDir = join(tmpDir, 'store');
    const store = new IterationStore({ rootDir: storeDir });
    const scadFile = join(tmpDir, 'box.scad');
    writeFileSync(scadFile, 'cube(10);\n', 'utf8');
    const realScad = realpathSync(scadFile);
    const { modelKey } = computeModelKey({ filePath: realScad });
    store.recordIteration({
      filePath: realScad,
      displayName: 'box.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'a'.repeat(64),
      entryFile: 'box.scad',
      sourceCode: 'cube(10);\n',
      files: [{ path: 'box.scad', content: 'cube(10);\n', encoding: 'utf8' }],
      overrides: {},
      parameters: [],
      logs: [],
      dataText: 'OFF\n0 0 0\n',
    });

    const authReg = new AuthorizedProjectRegistry(5);
    // Read-only lookup falls back to persisted modelKey
    assert.equal(authReg.resolveForModel(modelKey, undefined, store), realScad);
    // Disk-mutating lookup strictly requires an active session projectId
    assert.equal(
      authReg.resolveForModel(modelKey, undefined, store, { requireProjectId: true }),
      undefined
    );
    const activeId = authReg.register(realScad);
    assert.equal(
      authReg.resolveForModel(modelKey, activeId, store, { requireProjectId: true }),
      realScad
    );

    // 3. Async collectLocalFileBundle enforces single-file and total byte caps
    const bigInclude1 = join(tmpDir, 'big1.scad');
    const bigInclude2 = join(tmpDir, 'big2.scad');
    writeFileSync(bigInclude1, `// ${'z'.repeat(1000)}\n`, 'utf8');
    writeFileSync(bigInclude2, `// ${'y'.repeat(1000)}\n`, 'utf8');
    const mainScad = join(tmpDir, 'main.scad');
    writeFileSync(mainScad, 'include <big1.scad>\ninclude <big2.scad>\ncube(10);\n', 'utf8');

    const bundleOk = await collectLocalFileBundle(mainScad);
    assert.equal(bundleOk.files.length, 3);
    assert.ok(bundleOk.totalBytes > 2000);

    await assert.rejects(
      () => collectLocalFileBundle(mainScad, { maxSingleFileBytes: 500 }),
      /exceeds maximum allowed bundle file size/i
    );
    await assert.rejects(
      () => collectLocalFileBundle(mainScad, { maxSingleFileBytes: 1200, maxTotalBytes: 1800 }),
      /exceeds maximum aggregate size/i
    );

    // 4. Unified resolveContainedTargetPath & writeFileAtomicSafe refuse symlinks & leave no temp files
    const realTmp = realpathSync(tmpDir);
    const targetFile = join(realTmp, 'out.scad');
    const resolved = resolveContainedTargetPath({
      candidateRaw: targetFile,
      allowedRealRoots: [realTmp],
      label: 'test output',
      outsideErrorMessage: 'Refusing to write outside test root',
    });
    assert.equal(resolved.canonicalTarget, targetFile);
    writeFileAtomicSafe(targetFile, 'sphere(5);\n', {
      matchedRealRoot: realTmp,
      label: 'test output',
      tempPrefix: 'test-atomic',
    });
    assert.equal(readFileSync(targetFile, 'utf8'), 'sphere(5);\n');
    const leftovers = readdirSync(realTmp).filter((f) => f.includes('.test-atomic-'));
    assert.equal(leftovers.length, 0);

    const symFile = join(realTmp, 'sym.scad');
    symlinkSync(join(outsideDir, 'target.scad'), symFile);
    assert.throws(
      () =>
        writeFileAtomicSafe(symFile, 'cube(1);\n', {
          matchedRealRoot: realTmp,
          label: 'test output',
        }),
      /symlink/i
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('gitSource async helpers resolve repo root, read refs, reject invalid refs, and build HEAD bundles', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'openscad-gitsrc-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });

    const partPath = join(repoDir, 'part.scad');
    writeFileSync(partPath, 'w = 12;\ncube([w, 10, 10]);\n', 'utf8');
    execFileSync('git', ['add', 'part.scad'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial part geometry'], { cwd: repoDir, stdio: 'pipe' });

    // Working tree edit
    writeFileSync(partPath, 'w = 24;\ncube([w, 10, 10]);\n', 'utf8');

    const root = await resolveGitWorkspaceRootAsync(realpathSync(partPath));
    assert.equal(root, realpathSync(repoDir));

    const badRef = await readFileAtGitRefAsync(partPath, '--exec=id');
    assert.equal(badRef.ok, false);

    const headRead = await readFileAtGitRefAsync(partPath, 'HEAD');
    assert.equal(headRead.ok, true);
    if (headRead.ok) {
      assert.match(headRead.content, /w = 12/);
      assert.equal(headRead.commitSubject, 'Initial part geometry');
    }

    const headBundle = await loadGitRefBundleAsync(partPath, 'HEAD');
    assert.equal(headBundle.ok, true);
    if (headBundle.ok) {
      assert.equal(headBundle.label, 'HEAD');
      assert.equal(headBundle.entryFile, 'part.scad');
      assert.equal(headBundle.files.length, 1);
      assert.match(headBundle.files[0].content, /w = 12/);
    }

    const summary = await resolveGitHeadSummaryAsync(partPath, 'part.scad', '3d', 'HEAD');
    assert.ok(summary);
    assert.equal(summary.summary.id, 'git_head');
    assert.equal(summary.summary.label, 'HEAD');
    assert.equal(summary.summary.description, 'Initial part geometry');
    assert.equal(summary.summary.parameterState?.w, 12);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('deferredAssets LRU store evicts oldest entries by byte budget and serverApplyDiffInlineBudget defers oversized meshes', () => {
  const store = new DeferredAssetStore(2, 2048);
  const k1 = store.put({ mode: '3d', format: 'off', dataText: 'a'.repeat(1200) }, 'iter:111:v1');
  assert.equal(k1, 'iter:111:v1');
  const k2 = store.put({ mode: '3d', format: 'off', dataText: 'b'.repeat(1200) }, 'iter:111:v2');
  assert.equal(k2, 'iter:111:v2');
  // 2400 > 2048 bytes -> k1 evicted
  assert.equal(store.get(k1), undefined);
  assert.ok(store.get(k2));

  store.evictModel('111');
  assert.equal(store.get(k2), undefined);

  const big = 'OFF\n' + '0 0 0\n'.repeat(140_000); // > 750 KiB
  const budgeted = serverApplyDiffInlineBudget({
    mode: '3d',
    format: 'off',
    computationMode: 'overlay',
    omitLargeMesh: true,
    afterText: big,
    beforeText: 'OFF\n0 0 0\n',
  });
  assert.equal(budgeted.meshDeferred, true);
  assert.equal(budgeted.dataText, undefined);
  assert.ok(typeof budgeted.deferredMeshId === 'string' && budgeted.deferredMeshId.length > 0);
});

test('standaloneHtml caches viewer.html in memory and writes atomically with marker guard', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-htmlcache-'));
  try {
    clearViewerHtmlCache();
    const fakeViewer = join(tmpDir, 'viewer.html');
    writeFileSync(fakeViewer, '<html><body><!--OPENSCAD_PRELOAD--></body></html>', 'utf8');

    const first = getViewerHtml(fakeViewer);
    assert.ok(first.includes('<!--OPENSCAD_PRELOAD-->'));

    // Delete file on disk — cached value must still be returned without hitting disk
    unlinkSync(fakeViewer);
    const second = getViewerHtml(fakeViewer);
    assert.equal(second, first);

    clearViewerHtmlCache();
    assert.throws(() => getViewerHtml(fakeViewer));

    // Verify writeStandalonePreviewHtml refuses non-marker existing file
    const nonPreview = join(tmpDir, 'index.html');
    writeFileSync(nonPreview, '<html><body>unrelated user website</body></html>', 'utf8');
    assert.throws(
      () => writeStandalonePreviewHtml({ ok: true }, 'part.scad', nonPreview, tmpDir),
      /without OpenSCAD preview marker/i
    );
  } finally {
    clearViewerHtmlCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('requestRouter createMcpServerHandler handles initialize negotiation, tools/list annotations, -32602 unknown tools, and schema validation in-process', async () => {
  const out = new MockWritable();
  const transport = new JsonRpcTransport({ output: out as unknown as Writable });
  const handler = createMcpServerHandler({
    transport,
    getViewerHtmlFn: () => '<html><body>cached-viewer-html</body></html>',
  });

  // 1. initialize negotiates unsupported protocolVersion to DEFAULT_MCP_PROTOCOL_VERSION
  await handler.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2099-99-99',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
    },
  });
  assert.equal(handler.getClientSupportsUi(), true);

  // 2. tools/list reflects side-effecting readOnlyHint: false on preview_openscad & diff_openscad
  await handler.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

  // 3. resources/read uses injected cached HTML provider
  await handler.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: VIEWER_RESOURCE_URI },
  });

  // 4. tools/call unknown tool -> -32602 Invalid params
  await handler.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'does_not_exist', arguments: {} },
  });

  // 5. tools/call non-object arguments -> -32602 Invalid params
  await handler.handleRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: ['invalid'] as unknown as Record<string, unknown> },
  });

  // 6. tools/call invalid argument enum -> centralized tool error (isError: true)
  await handler.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'export_openscad', arguments: { code: 'cube(5);', format: 'png' } },
  });

  // 7. Unknown RPC method -> -32601 Method not found
  await handler.handleRequest({ jsonrpc: '2.0', id: 7, method: 'foo/bar', params: {} });

  const msgs = out.parsedMessages();
  const byId = new Map(msgs.map((m) => [m.id, m]));

  const initResult = byId.get(1)?.result as { protocolVersion: string };
  assert.equal(initResult.protocolVersion, DEFAULT_MCP_PROTOCOL_VERSION);

  const toolsResult = byId.get(2)?.result as { tools: typeof MCP_TOOLS };
  const previewTool = toolsResult.tools.find((t) => t.name === 'preview_openscad');
  const diffTool = toolsResult.tools.find((t) => t.name === 'diff_openscad');
  assert.equal(previewTool?.annotations.readOnlyHint, false);
  assert.equal(diffTool?.annotations.readOnlyHint, false);

  const readResult = byId.get(3)?.result as { contents: Array<{ text: string }> };
  assert.equal(readResult.contents[0].text, '<html><body>cached-viewer-html</body></html>');

  const unknownToolErr = byId.get(4)?.error as { code: number; message: string };
  assert.equal(unknownToolErr.code, JSONRPC_INVALID_PARAMS);
  assert.match(unknownToolErr.message, /Unknown tool/);

  const badArgsErr = byId.get(5)?.error as { code: number };
  assert.equal(badArgsErr.code, JSONRPC_INVALID_PARAMS);

  const schemaErr = byId.get(6)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; error: string };
  };
  assert.equal(schemaErr.isError, true);
  assert.equal(schemaErr.structuredContent.ok, false);
  assert.match(schemaErr.structuredContent.error, /format/);

  const methodErr = byId.get(7)?.error as { code: number };
  assert.equal(methodErr.code, JSONRPC_METHOD_NOT_FOUND);

  transport.dispose();
});

test('built mcp-server.mjs returns -32700, -32600, -32602, negotiates protocolVersion, and exits cleanly after stdin close', async () => {
  const child = spawn('node', [BUILT_SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR },
  });

  const responses: Array<Record<string, unknown>> = [];
  let buf = '';

  const expectedCount = 5;
  const donePromise = new Promise<void>((resolveDone, rejectDone) => {
    const timer = setTimeout(
      () => rejectDone(new Error(`Timed out waiting for ${expectedCount} protocol responses (got ${responses.length})`)),
      10_000
    );
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      if (responses.length >= expectedCount) {
        clearTimeout(timer);
        resolveDone();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
  });

  // 1. Malformed JSON -> -32700
  child.stdin.write('{malformed json line\n');
  // 2. Wrong jsonrpc version -> -32600
  child.stdin.write(`${JSON.stringify({ jsonrpc: '1.0', id: 11, method: 'ping' })}\n`);
  // 3. Unsupported protocolVersion -> negotiated to 2025-03-26
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'initialize', params: { protocolVersion: '1999-01-01' } })}\n`
  );
  // 4. Unknown tool -> -32602
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'bogus_tool', arguments: {} } })}\n`
  );
  // 5. Healthy ping -> {}
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping', params: {} })}\n`);

  await donePromise;

  const parseErrResp = responses.find((r) => (r.error as { code?: number } | undefined)?.code === JSONRPC_PARSE_ERROR);
  assert.ok(parseErrResp, 'expected -32700 Parse Error response');
  assert.equal(parseErrResp.id, null);

  const invalidReqResp = responses.find((r) => r.id === 11);
  assert.equal((invalidReqResp?.error as { code?: number })?.code, JSONRPC_INVALID_REQUEST);

  const initResp = responses.find((r) => r.id === 12);
  assert.equal(
    (initResp?.result as { protocolVersion?: string })?.protocolVersion,
    DEFAULT_MCP_PROTOCOL_VERSION
  );

  const unknownToolResp = responses.find((r) => r.id === 13);
  assert.equal((unknownToolResp?.error as { code?: number })?.code, JSONRPC_INVALID_PARAMS);

  const pingResp = responses.find((r) => r.id === 14);
  assert.deepEqual(pingResp?.result, {});

  // Graceful stdin close exit
  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error('Server did not exit cleanly')), 3000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
    child.stdin.end();
  });
  assert.equal(exitCode, 0);
});
