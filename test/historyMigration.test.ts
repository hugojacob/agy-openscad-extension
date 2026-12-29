// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  convertWorkspaceHistoryBatchAsync,
  ensureModelHistoryConvertedAsync,
  probeLegacyCacheRootAsync,
} from '../src/mcp-app/historyMigrationService.ts';
import {
  IterationStore,
  computeModelKey,
} from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import { JsonRpcTransport } from '../src/mcp-app/transport.ts';
import {
  WORKSPACE_HISTORY_DIR_NAME,
  commitWorkspaceHistorySeriesAsync,
  hydrateExternalIterationFilesFromGitAsync,
} from '../src/mcp-app/workspaceHistoryGit.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_CONVERTER_SCRIPT = join(REPO_ROOT, 'scripts', 'convert-openscad-history.ts');

const SAMPLE_OFF = [
  'OFF',
  '4 4 0',
  '0 0 0',
  '10 0 0',
  '0 10 0',
  '0 0 10',
  '3 0 1 2',
  '3 0 1 3',
  '3 1 2 3',
  '3 2 0 3',
].join('\n');

class CaptureWritable extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    callback();
  }

  messages(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

function writeLegacyV15Model(
  legacyRoot: string,
  filePath: string,
  displayName: string,
  versions: Array<{ id: string; index: number; timestamp: number; sourceCode: string; omitFiles?: boolean }>
): string {
  const identity = computeModelKey({ filePath, displayName });
  const modelDir = join(legacyRoot, identity.modelKey);
  const itemsDir = join(modelDir, 'items');
  mkdirSync(itemsDir, { recursive: true });

  const metas = versions.map((v) => {
    const bundleFileName = `${v.id}.bundle.json.gz`;
    const meshFileName = `${v.id}.off.gz`;
    const bundle = {
      schemaVersion: 1,
      id: v.id,
      entryFile: displayName,
      sourceCode: v.sourceCode,
      files: v.omitFiles ? [] : [{ path: displayName, content: v.sourceCode, encoding: 'utf8' }],
      overrides: {},
      backend: 'manifold',
      logs: [],
    };
    const bundleBuf = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'));
    const meshBuf = gzipSync(Buffer.from(SAMPLE_OFF, 'utf8'));
    writeFileSync(join(itemsDir, bundleFileName), bundleBuf);
    writeFileSync(join(itemsDir, meshFileName), meshBuf);
    return {
      id: v.id,
      index: v.index,
      label: `v${v.index}`,
      timestamp: v.timestamp,
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: `sha_${v.id}`,
      displayName,
      entryFile: displayName,
      hasCachedMesh: true,
      meshFileName,
      meshBytesDisk: meshBuf.length,
      bundleFileName,
      bundleBytesDisk: bundleBuf.length,
    };
  });

  const manifest = {
    schemaVersion: 1,
    modelKey: identity.modelKey,
    canonicalId: identity.canonicalId,
    displayName,
    filePath,
    isInline: false,
    nextIndex: versions.length + 1,
    updatedAt: versions[versions.length - 1]?.timestamp ?? Date.now(),
    iterations: metas,
  };
  writeFileSync(join(modelDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return identity.modelKey;
}

test('HIST-1 & HIST-5: legacy v1.5-v1.8 store converts with distinct parameterState and chronological 1-commit-per-version Git history surviving fresh git clone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-v15-'));
  try {
    const ws = join(root, 'project');
    const legacyRoot = join(root, 'legacy-iters');
    mkdirSync(ws, { recursive: true });
    mkdirSync(legacyRoot, { recursive: true });

    const scadPath = join(ws, 'bracket.scad');
    const v1Code = 'width = 10;\ncube([width, 10, 5]);\n';
    const v2Code = 'width = 25;\ncube([width, 10, 5]);\n';
    writeFileSync(scadPath, v2Code, 'utf8');

    const modelKey = writeLegacyV15Model(legacyRoot, scadPath, 'bracket.scad', [
      { id: 'iter_0001_aaaaaaaa', index: 1, timestamp: 1700000001000, sourceCode: v1Code, omitFiles: true },
      { id: 'iter_0002_bbbbbbbb', index: 2, timestamp: 1700000002000, sourceCode: v2Code },
    ]);

    const defaultStore = new IterationStore({ rootDir: legacyRoot });
    const ctx = createServerContext({
      iterationStore: defaultStore,
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    // 1. Read-only lookup MUST NOT create .git or .openscad_history, yet still returns legacy history!
    const roHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: scadPath,
      modelKey,
      ensureGit: false,
    });
    assert.equal(roHandle.isWorkspaceHistory, false, 'read-only call must not initialize workspace history');
    assert.equal(existsSync(join(ws, '.git')), false, 'read-only call must not run git init');
    assert.equal(existsSync(join(ws, WORKSPACE_HISTORY_DIR_NAME)), false, 'read-only call must not create .openscad_history');
    assert.equal((await roHandle.store.listIterationsAsync(modelKey)).length, 2);

    // 2. Authorized write triggers conversion + chronological series commit
    const rwHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: scadPath,
      modelKey,
      ensureGit: true,
    });
    assert.equal(rwHandle.isWorkspaceHistory, true);
    assert.ok(existsSync(join(ws, '.git')), 'git repo should be initialized on write');
    assert.ok(existsSync(join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'source', 'bracket.scad')));

    // Verify distinct parameterState for v1 (width=10) vs v2 (width=25)
    const iters = await rwHandle.store.listIterationsAsync(modelKey);
    assert.equal(iters.length, 2);
    assert.equal(iters[0].parameterState?.width, 10, 'v1 parameterState must keep width=10 (not poisoned with v2)');
    assert.equal(iters[1].parameterState?.width, 25, 'v2 parameterState must be width=25');

    // Verify legacy empty-files v1 bundle now has hydrated files and cache/*.off.gz
    const loadedV1 = await rwHandle.loadIterationAsync(modelKey, 'iter_0001_aaaaaaaa');
    assert.ok(loadedV1);
    assert.equal(loadedV1.sourceCode, v1Code);
    assert.equal(loadedV1.files.length, 1);
    assert.ok(existsSync(join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'cache', 'iter_0001_aaaaaaaa.off.gz')));

    // 3. Simulate a fresh `git clone` (no untracked items/<id>/ folders) and verify Git hydration recovers v1 !== v2!
    const clonedWs = join(root, 'cloned-project');
    execFileSync('git', ['clone', ws, clonedWs], { stdio: 'pipe' });
    assert.equal(
      existsSync(join(clonedWs, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items', 'iter_0001_aaaaaaaa')),
      false,
      'fresh clone must not contain untracked local snapshot dir'
    );
    const clonedStore = new IterationStore({
      rootDir: join(clonedWs, WORKSPACE_HISTORY_DIR_NAME),
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    const missingV1 = await clonedStore.getIterationAsync(modelKey, 'iter_0001_aaaaaaaa');
    assert.ok(missingV1?.missingExternalFiles && missingV1.missingExternalFiles.length > 0);

    const hydratedV1 = await hydrateExternalIterationFilesFromGitAsync({
      workspaceRoot: clonedWs,
      modelKey,
      iterationId: 'iter_0001_aaaaaaaa',
      missingFiles: missingV1.missingExternalFiles,
    });
    assert.equal(hydratedV1.length, 1);
    assert.equal(hydratedV1[0].content, v1Code, 'fresh clone must hydrate exact v1 source (width=10), not v2');

    const loadedClonedV2 = await clonedStore.getIterationAsync(modelKey, 'iter_0002_bbbbbbbb');
    assert.ok(loadedClonedV2, 'latest ok iteration v2 should load on fresh clone');
    assert.equal(loadedClonedV2.sourceCode, v2Code, 'fresh clone must load exact v2 source (width=25) from source/');
    assert.notEqual(hydratedV1[0].content, loadedClonedV2.sourceCode, 'v1 and v2 must remain distinct on fresh clone');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-2 & HIST-3: split history merges chronologically without duplicates, and clear_iterations writes tombstone preventing resurrection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-split-'));
  try {
    const ws = join(root, 'project');
    const legacyRoot = join(root, 'legacy-iters');
    mkdirSync(ws, { recursive: true });
    mkdirSync(legacyRoot, { recursive: true });

    const scadPath = join(ws, 'gear.scad');
    const v1Code = 'teeth = 12;\ncylinder(r=teeth, h=5);\n';
    const v2Code = 'teeth = 16;\ncylinder(r=teeth, h=5);\n';
    const v3Code = 'teeth = 24;\ncylinder(r=teeth, h=5);\n';
    writeFileSync(scadPath, v3Code, 'utf8');

    const modelKey = writeLegacyV15Model(legacyRoot, scadPath, 'gear.scad', [
      { id: 'iter_0001_11111111', index: 1, timestamp: 1700000010000, sourceCode: v1Code },
      { id: 'iter_0002_22222222', index: 2, timestamp: 1700000020000, sourceCode: v2Code },
    ]);

    // Pre-populate .openscad_history with v3 ONLY (split-brain scenario)
    const wsHistDir = join(ws, WORKSPACE_HISTORY_DIR_NAME);
    const wsStore = new IterationStore({
      rootDir: wsHistDir,
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    await wsStore.recordIterationAsync({
      filePath: scadPath,
      displayName: 'gear.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_v3',
      entryFile: 'gear.scad',
      sourceCode: v3Code,
      files: [{ path: 'gear.scad', content: v3Code, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
      timestamp: 1700000030000,
    });

    const defaultStore = new IterationStore({ rootDir: legacyRoot });
    const ctx = createServerContext({
      iterationStore: defaultStore,
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    const handle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: scadPath,
      modelKey,
      ensureGit: true,
    });
    const mergedIters = await handle.store.listIterationsAsync(modelKey);
    assert.equal(mergedIters.length, 3, 'split history should merge legacy v1,v2 + workspace v3');
    assert.deepEqual(
      mergedIters.map((i) => i.label),
      ['v1', 'v2', 'v3']
    );
    assert.equal(mergedIters[0].parameterState?.teeth, 12);
    assert.equal(mergedIters[1].parameterState?.teeth, 16);
    assert.equal(mergedIters[2].parameterState?.teeth, 24);

    // Authorized clear_iterations via MCP router must clear wsStore AND tombstone defaultStore
    const projectId = ctx.authorizedProjects.register(scadPath);
    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const router = createMcpServerHandler({ transport, serverContext: ctx, enforceLifecycle: false });

    await router.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'clear_iterations', modelKey, projectId },
      },
    });
    const clearMsg = out.messages().find((m) => m.id === 1) as { result?: { isError?: boolean } };
    assert.equal(clearMsg.result?.isError, false);

    // Subsequent authorized write resolution MUST NOT resurrect legacy defaultStore history!
    const afterClearHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: scadPath,
      modelKey,
      projectId,
      ensureGit: true,
    });
    assert.equal(
      (await afterClearHandle.store.listIterationsAsync(modelKey)).length,
      0,
      'cleared history must never resurrect from legacy defaultStore'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-4: early PR #97 .openscad_history (inline schemaVersion 1, items/*.off.gz) upgrades in-place cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-pr97-'));
  try {
    const ws = join(root, 'project');
    mkdirSync(ws, { recursive: true });
    const scadPath = join(ws, 'case.scad');
    const v1Code = 'wall = 2;\ncube(10 + wall);\n';
    const v2Code = 'wall = 4;\ncube(10 + wall);\n';
    writeFileSync(scadPath, v2Code, 'utf8');

    // Seed early PR #97 style directly inside <ws>/.openscad_history (no source/, gzipped v1 bundles, items/*.off.gz)
    const wsHistDir = join(ws, WORKSPACE_HISTORY_DIR_NAME);
    const modelKey = writeLegacyV15Model(wsHistDir, scadPath, 'case.scad', [
      { id: 'iter_0001_cccc1111', index: 1, timestamp: 1700000100000, sourceCode: v1Code },
      { id: 'iter_0002_dddd2222', index: 2, timestamp: 1700000200000, sourceCode: v2Code },
    ]);

    const wsStore = new IterationStore({
      rootDir: wsHistDir,
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    const defaultStore = new IterationStore({ rootDir: join(root, 'empty-default') });
    const conv = await ensureModelHistoryConvertedAsync({
      wsStore,
      defaultStore,
      workspaceRoot: ws,
      modelKey,
      absEntry: scadPath,
      commitSeriesAsync: (snapshots, prefix) =>
        commitWorkspaceHistorySeriesAsync({
          workspaceRoot: ws,
          modelKey,
          snapshots,
          commitMessagePrefix: prefix,
        }),
    });

    assert.equal(conv.changed, true);
    assert.equal(conv.upgradedBundles, 2);
    assert.equal(conv.movedMeshes, 2);
    assert.equal(conv.committed, true);

    const itemsDir = join(wsHistDir, modelKey, 'items');
    const cacheDir = join(wsHistDir, modelKey, 'cache');
    assert.ok(existsSync(join(itemsDir, 'iter_0001_cccc1111.bundle.json')));
    assert.equal(existsSync(join(itemsDir, 'iter_0001_cccc1111.bundle.json.gz')), false);
    assert.ok(existsSync(join(itemsDir, 'iter_0001_cccc1111', 'case.scad')));
    assert.ok(existsSync(join(cacheDir, 'iter_0001_cccc1111.off.gz')));
    assert.equal(existsSync(join(itemsDir, 'iter_0001_cccc1111.off.gz')), false);
    assert.equal(readFileSync(join(wsHistDir, modelKey, 'source', 'case.scad'), 'utf8'), v2Code);

    const manifest = await wsStore.getManifestMetaAsync(modelKey);
    assert.equal(manifest?.workspaceRelPath, 'case.scad');
    assert.equal(manifest?.iterations[0].parameterState?.wall, 2);
    assert.equal(manifest?.iterations[1].parameterState?.wall, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-6: relocated project rekeys cleanly AND subdir .openscad_history is adopted after parent git init', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-reloc-'));
  try {
    // Part A: Relocated / copied workspace
    const dirA = join(root, 'repo-a');
    mkdirSync(dirA, { recursive: true });
    const scadA = join(dirA, 'mount.scad');
    writeFileSync(scadA, 'dia = 8;\ncylinder(d=dia, h=10);\n', 'utf8');

    const storeA = new IterationStore({
      rootDir: join(dirA, WORKSPACE_HISTORY_DIR_NAME),
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    await storeA.recordIterationAsync({
      filePath: scadA,
      displayName: 'mount.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_mount_1',
      entryFile: 'mount.scad',
      sourceCode: 'dia = 8;\ncylinder(d=dia, h=10);\n',
      files: [{ path: 'mount.scad', content: 'dia = 8;\ncylinder(d=dia, h=10);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    const oldModelKey = computeModelKey({ filePath: scadA }).modelKey;

    // Move project from repo-a -> repo-b (old path no longer exists)
    const dirB = join(root, 'repo-b');
    cpSync(dirA, dirB, { recursive: true });
    rmSync(dirA, { recursive: true, force: true });

    const scadB = join(dirB, 'mount.scad');
    const newModelKey = computeModelKey({ filePath: scadB }).modelKey;
    assert.notEqual(oldModelKey, newModelKey);

    const ctxB = createServerContext({
      iterationStore: new IterationStore({ rootDir: join(root, 'default-b') }),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const handleB = await ctxB.resolveIterationStoreForModelAsync({
      absEntry: scadB,
      modelKey: newModelKey,
      ensureGit: true,
    });
    const itersB = await handleB.store.listIterationsAsync(newModelKey);
    assert.equal(itersB.length, 1, 'relocated project history should be rekeyed to new modelKey');
    const manifestB = await handleB.store.getManifestMetaAsync(newModelKey);
    assert.ok(manifestB?.migratedFromModelKeys?.includes(oldModelKey));

    // Part B: Subdirectory `.openscad_history` adopted after parent `git init`
    const parentWs = join(root, 'monorepo');
    const subDir = join(parentWs, 'parts');
    mkdirSync(subDir, { recursive: true });
    const subScad = join(subDir, 'clip.scad');
    const clipCode = 'len = 15;\ncube([len, 4, 4]);\n';
    writeFileSync(subScad, clipCode, 'utf8');

    const subStore = new IterationStore({
      rootDir: join(subDir, WORKSPACE_HISTORY_DIR_NAME),
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    await subStore.recordIterationAsync({
      filePath: subScad,
      displayName: 'clip.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_clip_1',
      entryFile: 'clip.scad',
      sourceCode: clipCode,
      files: [{ path: 'clip.scad', content: clipCode, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });

    // User later runs `git init` in parent monorepo
    execFileSync('git', ['init'], { cwd: parentWs, stdio: 'pipe' });
    const clipKey = computeModelKey({ filePath: subScad }).modelKey;
    const ctxParent = createServerContext({
      iterationStore: new IterationStore({ rootDir: join(root, 'default-parent') }),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    // Read-only lookup still finds subdir history without mutating parent
    const roSub = await ctxParent.resolveIterationStoreForModelAsync({
      absEntry: subScad,
      modelKey: clipKey,
      ensureGit: false,
    });
    assert.equal((await roSub.store.listIterationsAsync(clipKey)).length, 1);

    // Authorized write adopts subdir history into parent `.openscad_history`
    const rwParent = await ctxParent.resolveIterationStoreForModelAsync({
      absEntry: subScad,
      modelKey: clipKey,
      ensureGit: true,
    });
    assert.equal(rwParent.workspaceRoot, parentWs);
    assert.equal((await rwParent.store.listIterationsAsync(clipKey)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-8: cross-workspace isolation prevents bare-filename leaks while supporting edited-file source similarity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-iso-'));
  try {
    const wsOther = join(root, 'other-project');
    const wsActive = join(root, 'active-project');
    mkdirSync(wsOther, { recursive: true });
    mkdirSync(wsActive, { recursive: true });

    const otherScad = join(wsOther, 'box.scad');
    const otherCode = [
      'secret_width = 42;',
      'secret_height = 18;',
      'module secret_hinge() { cube([secret_width, secret_height, 3]); }',
      'secret_hinge();',
    ].join('\n');
    writeFileSync(otherScad, otherCode, 'utf8');

    const defaultStore = new IterationStore({ rootDir: join(root, 'default-iters') });
    const ctx = createServerContext({
      iterationStore: defaultStore,
      logger: new ServerLogger({ stderrMinLevel: null }),
    });

    // Record history in wsOther
    const otherKey = computeModelKey({ filePath: otherScad }).modelKey;
    const otherHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: otherScad,
      modelKey: otherKey,
      ensureGit: true,
    });
    await otherHandle.store.recordIterationAsync({
      filePath: otherScad,
      displayName: 'box.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_other_1',
      entryFile: 'box.scad',
      sourceCode: otherCode,
      files: [{ path: 'box.scad', content: otherCode, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });

    // Completely unrelated `box.scad` opened outside wsOther MUST NOT match wsOther's history!
    const unrelatedCode = 'radius = 99;\nsphere(r=radius);\n';
    const leaked = await ctx.findModelAcrossStoresAsync('box.scad', unrelatedCode, {
      allowActiveWorkspaceNameFallback: true,
    });
    assert.equal(leaked, null, 'unrelated file with same basename must NEVER leak history from another workspace');

    // Slightly edited version of otherCode (high Jaccard similarity) SHOULD match via Tier 1 source similarity
    const editedOtherCode = [
      'secret_width = 50;',
      'secret_height = 18;',
      'module secret_hinge() { cube([secret_width, secret_height, 3]); }',
      'secret_hinge();',
    ].join('\n');
    const similar = await ctx.findModelAcrossStoresAsync('box.scad', editedOtherCode, {
      allowActiveWorkspaceNameFallback: true,
    });
    assert.equal(similar?.model.modelKey, otherKey, 'edited file with high structural similarity should match');

    // Within active workspace (registered in authorizedProjects), unambiguous name-only fallback works even after rewrite
    const activeScad = join(wsActive, 'panel.scad');
    writeFileSync(activeScad, 'cube(5);\n', 'utf8');
    const activeKey = computeModelKey({ filePath: activeScad }).modelKey;
    ctx.authorizedProjects.register(activeScad);
    const activeHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: activeScad,
      modelKey: activeKey,
      ensureGit: true,
    });
    await activeHandle.store.recordIterationAsync({
      filePath: activeScad,
      displayName: 'panel.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_active_1',
      entryFile: 'panel.scad',
      sourceCode: 'cube(5);\n',
      files: [{ path: 'panel.scad', content: 'cube(5);\n', encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    const rewrittenMatch = await ctx.findModelAcrossStoresAsync('panel.scad', 'sphere(20);\n', {
      allowActiveWorkspaceNameFallback: true,
    });
    assert.equal(rewrittenMatch?.model.modelKey, activeKey);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-7 & HIST-10: CLI convert-openscad-history.ts --dry-run writes zero files, live converts & is idempotent, and probeLegacyCacheRootAsync honors isolation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-cli-'));
  try {
    const ws = join(root, 'workspace');
    const legacyDir = join(root, 'legacy-store');
    mkdirSync(ws, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const scadPath = join(ws, 'stand.scad');
    const v1 = 'angle = 30;\ncube([10, 10, angle]);\n';
    const v2 = 'angle = 45;\ncube([10, 10, angle]);\n';
    writeFileSync(scadPath, v2, 'utf8');
    writeLegacyV15Model(legacyDir, scadPath, 'stand.scad', [
      { id: 'iter_0001_aaaa1111', index: 1, timestamp: 1700001000000, sourceCode: v1 },
      { id: 'iter_0002_bbbb2222', index: 2, timestamp: 1700002000000, sourceCode: v2 },
    ]);

    // 1. Dry-run via CLI MUST NOT create .git or .openscad_history
    const dryStdout = execFileSync(
      process.execPath,
      [CLI_CONVERTER_SCRIPT, '--workspace', ws, '--legacy-dir', legacyDir, '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, OPENSCAD_ITERATIONS_DIR: legacyDir },
      }
    );
    const dryReport = JSON.parse(dryStdout) as {
      dryRun: boolean;
      modelsInspected: number;
      modelsConverted: number;
    };
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.modelsInspected, 1);
    assert.equal(dryReport.modelsConverted, 1);
    assert.equal(existsSync(join(ws, '.git')), false, '--dry-run must not run git init');
    assert.equal(existsSync(join(ws, WORKSPACE_HISTORY_DIR_NAME)), false, '--dry-run must not create .openscad_history');

    // 2. Live run converts and commits chronologically
    const liveStdout = execFileSync(
      process.execPath,
      [CLI_CONVERTER_SCRIPT, '--workspace', ws, '--legacy-dir', legacyDir, '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, OPENSCAD_ITERATIONS_DIR: legacyDir },
      }
    );
    const liveReport = JSON.parse(liveStdout) as {
      dryRun: boolean;
      modelsConverted: number;
      entries: Array<{ committed: boolean }>;
    };
    assert.equal(liveReport.dryRun, false);
    assert.equal(liveReport.modelsConverted, 1);
    assert.equal(liveReport.entries[0]?.committed, true);
    assert.ok(existsSync(join(ws, '.git')));

    // 3. Second live run is idempotent (0 changes)
    const secondReport = await convertWorkspaceHistoryBatchAsync({
      workspaceRoot: ws,
      legacyDirs: [legacyDir],
      dryRun: false,
      env: { ...process.env, OPENSCAD_ITERATIONS_DIR: legacyDir },
    });
    assert.equal(secondReport.modelsConverted, 0, 'second conversion run must be idempotent');

    // 4. probeLegacyCacheRootAsync respects OPENSCAD_ITERATIONS_DIR & isIsolatedStore gating
    const gated = await probeLegacyCacheRootAsync({
      defaultStoreRoot: legacyDir,
      env: { OPENSCAD_ITERATIONS_DIR: legacyDir },
      isIsolatedStore: false,
    });
    assert.equal(gated, null);
    const gatedIsolated = await probeLegacyCacheRootAsync({
      defaultStoreRoot: legacyDir,
      env: {},
      isIsolatedStore: true,
    });
    assert.equal(gatedIsolated, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AUDIT-D3: unauthorized migrate_history_metadata is rejected BEFORE creating .git or .openscad_history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-auth-'));
  try {
    const ws = join(root, 'project');
    const legacyDir = join(root, 'legacy-iters');
    mkdirSync(ws, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    const scadPath = join(ws, 'secret.scad');
    writeFileSync(scadPath, 'cube(5);\n', 'utf8');
    const modelKey = writeLegacyV15Model(legacyDir, scadPath, 'secret.scad', [
      { id: 'iter_0001_eeee1111', index: 1, timestamp: 1700003000000, sourceCode: 'cube(5);\n' },
    ]);

    const ctx = createServerContext({
      iterationStore: new IterationStore({ rootDir: legacyDir }),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const router = createMcpServerHandler({ transport, serverContext: ctx, enforceLifecycle: false });

    await router.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'migrate_history_metadata', modelKey },
      },
    });
    const resp = out.messages().find((m) => m.id === 9) as { result?: { isError?: boolean } };
    assert.equal(resp.result?.isError, true, 'unauthorized migrate_history_metadata must be rejected');
    assert.equal(existsSync(join(ws, '.git')), false, 'rejected call must not run git init');
    assert.equal(existsSync(join(ws, WORKSPACE_HISTORY_DIR_NAME)), false, 'rejected call must not create .openscad_history');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HIST-1 guard: hydrateExternalIterationFilesFromGitAsync refuses poisoned legacy single-commit batch migrations (>1 bundle added)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-poison-'));
  try {
    const ws = join(root, 'repo');
    mkdirSync(ws, { recursive: true });
    execFileSync('git', ['init'], { cwd: ws, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: ws, stdio: 'pipe' });

    const scadPath = join(ws, 'part.scad');
    writeFileSync(scadPath, 'size = 99;\ncube(size);\n', 'utf8');
    const modelKey = computeModelKey({ filePath: scadPath }).modelKey;
    const itemsDir = join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items');
    const sourceDir = join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'source');
    mkdirSync(itemsDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'part.scad'), 'size = 99;\ncube(size);\n', 'utf8');
    writeFileSync(join(itemsDir, 'iter_0001_1111aaaa.bundle.json'), JSON.stringify({ schemaVersion: 2, id: 'iter_0001_1111aaaa', entryFile: 'part.scad', files: [{ path: 'part.scad', encoding: 'utf8', external: true }] }));
    writeFileSync(join(itemsDir, 'iter_0002_2222bbbb.bundle.json'), JSON.stringify({ schemaVersion: 2, id: 'iter_0002_2222bbbb', entryFile: 'part.scad', files: [{ path: 'part.scad', encoding: 'utf8', external: true }] }));
    execFileSync('git', ['add', '-f', '.openscad_history'], { cwd: ws, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'legacy single batch migration'], { cwd: ws, stdio: 'pipe' });

    const recovered = await hydrateExternalIterationFilesFromGitAsync({
      workspaceRoot: ws,
      modelKey,
      iterationId: 'iter_0001_1111aaaa',
      missingFiles: [{ path: 'part.scad', encoding: 'utf8', external: true }],
    });
    assert.deepEqual(
      recovered,
      [],
      'must refuse to hydrate v1 from a legacy commit that added multiple iteration bundles at once'
    );
    assert.ok(readdirSync(itemsDir).length === 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R1/R2 regressions: Git-hydrated migrate_history_metadata, fresh-clone diff context, subdir adoption, and migratedFromModelKeys tombstone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-r1r2-'));
  try {
    // 1. Fresh-clone Git-hydrated migrate_history_metadata + get_iteration_diff_context via MCP router
    const ws = join(root, 'fresh-clone');
    mkdirSync(ws, { recursive: true });
    const scadPath = join(ws, 'bracket.scad');
    const v1Code = 'width = 14;\nheight = 8;\ncube([width, height, 4]);\n';
    const v2Code = 'width = 22;\nheight = 12;\ncube([width, height, 4]);\n';
    writeFileSync(scadPath, v2Code, 'utf8');

    const defaultStore = new IterationStore({ rootDir: join(root, 'default-store') });
    const ctx = createServerContext({
      iterationStore: defaultStore,
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const modelKey = computeModelKey({ filePath: scadPath }).modelKey;
    const projectId = ctx.authorizedProjects.register(scadPath);

    const handle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: scadPath,
      modelKey,
      projectId,
      ensureGit: true,
    });
    const rec1 = await handle.store.recordIterationAsync({
      filePath: scadPath,
      displayName: 'bracket.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_bracket_v1',
      entryFile: 'bracket.scad',
      sourceCode: v1Code,
      files: [{ path: 'bracket.scad', content: v1Code, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    await handle.commitHistoryAsync('openscad(bracket.scad): v1', modelKey);

    const rec2 = await handle.store.recordIterationAsync({
      filePath: scadPath,
      displayName: 'bracket.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_bracket_v2',
      entryFile: 'bracket.scad',
      sourceCode: v2Code,
      files: [{ path: 'bracket.scad', content: v2Code, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    await handle.commitHistoryAsync('openscad(bracket.scad): v2', modelKey);

    // Strip parameterState from manifest AND delete items/<v1.id>/ directory to simulate fresh clone of legacy v2 bundle
    const manifestPath = join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      iterations: Array<Record<string, unknown>>;
    };
    for (const it of manifest.iterations) {
      delete it.parameterState;
      delete it.parameterCount;
      delete it.parameterMetadataMissing;
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    rmSync(join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items', rec1.iteration.id), {
      recursive: true,
      force: true,
    });

    const out = new CaptureWritable();
    const transport = new JsonRpcTransport({ output: out as unknown as Writable });
    const router = createMcpServerHandler({ transport, serverContext: ctx, enforceLifecycle: false });

    await router.handleRequest({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'migrate_history_metadata', modelKey, projectId },
      },
    });
    const migResp = out.messages().find((m) => m.id === 101) as {
      result?: { isError?: boolean; structuredContent?: { iterations?: Array<{ parameterState?: Record<string, unknown> }> } };
    };
    assert.equal(migResp.result?.isError, false, 'Git-hydrated migrate_history_metadata must succeed');
    const migratedIters = migResp.result?.structuredContent?.iterations ?? [];
    assert.equal(migratedIters.length, 2);
    assert.equal(migratedIters[0]?.parameterState?.width, 14, 'v1 parameterState must hydrate from Git');
    assert.equal(migratedIters[1]?.parameterState?.width, 22, 'v2 parameterState must be recovered');

    // Delete items/<v1.id>/ again and verify get_iteration_diff_context hydrates from Git cleanly
    rmSync(join(ws, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items', rec1.iteration.id), {
      recursive: true,
      force: true,
    });
    await router.handleRequest({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: {
          action: 'get_iteration_diff_context',
          modelKey,
          iterationIds: [rec1.iteration.id],
          targetIterationId: rec2.iteration.id,
        },
      },
    });
    const diffCtxResp = out.messages().find((m) => m.id === 102) as {
      result?: { isError?: boolean; structuredContent?: { diffs?: Array<{ unifiedDiff?: string }> } };
    };
    assert.equal(diffCtxResp.result?.isError, false);
    const diffText = diffCtxResp.result?.structuredContent?.diffs?.[0]?.unifiedDiff ?? '';
    assert.match(diffText, /-width = 14;/);
    assert.match(diffText, /\+width = 22;/);

    // 2. clear_iterations must tombstone migratedFromModelKeys so rekeyed legacy history never resurrects
    const oldAliasKey = 'f'.repeat(64);
    const legacyDir = join(root, 'default-store', oldAliasKey);
    mkdirSync(join(legacyDir, 'items'), { recursive: true });
    writeFileSync(
      join(legacyDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        modelKey: oldAliasKey,
        canonicalId: `file:${scadPath}`,
        displayName: 'bracket.scad',
        filePath: scadPath,
        isInline: false,
        nextIndex: 2,
        updatedAt: 1700001000000,
        iterations: [
          {
            id: 'iter_0001_a11a5001',
            index: 1,
            label: 'v1',
            timestamp: 1700001000000,
            trigger: 'llm',
            status: 'ok',
            mode: '3d',
            format: 'off',
            backend: 'manifold',
            depsSha256: 'sha_old_alias',
            entryFile: 'bracket.scad',
            displayName: 'bracket.scad',
            hasCachedMesh: false,
            bundleFileName: 'iter_0001_a11a5001.bundle.json',
            bundleBytesDisk: 120,
            meshBytesDisk: 0,
          },
        ],
      }),
      'utf8'
    );
    writeFileSync(
      join(legacyDir, 'items', 'iter_0001_a11a5001.bundle.json'),
      JSON.stringify({ id: 'iter_0001_a11a5001', entryFile: 'bracket.scad', sourceCode: v1Code }),
      'utf8'
    );
    // Attach migratedFromModelKeys to current workspace manifest before clearing
    const curMan = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    curMan.migratedFromModelKeys = [oldAliasKey];
    writeFileSync(manifestPath, JSON.stringify(curMan, null, 2), 'utf8');

    await router.handleRequest({
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'clear_iterations', modelKey, projectId },
      },
    });
    const clearResp = out.messages().find((m) => m.id === 103) as { result?: { isError?: boolean } };
    assert.equal(clearResp.result?.isError, false);
    const oldMarker = await defaultStore.readMigrationMarkerAsync(oldAliasKey);
    assert.ok(oldMarker?.clearedAt, 'clear_iterations must tombstone migratedFromModelKeys in legacy store');

    // 3. Subdir .openscad_history adopted into parent Git root via migrate_history_metadata
    const parentWs = join(root, 'parent-repo');
    const subDir = join(parentWs, 'nested');
    mkdirSync(subDir, { recursive: true });
    const subScad = join(subDir, 'hinge.scad');
    const hingeCode = 'pin = 3;\ncylinder(r=pin, h=10);\n';
    writeFileSync(subScad, hingeCode, 'utf8');
    const subStore = new IterationStore({
      rootDir: join(subDir, WORKSPACE_HISTORY_DIR_NAME),
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    await subStore.recordIterationAsync({
      filePath: subScad,
      displayName: 'hinge.scad',
      trigger: 'llm',
      status: 'ok',
      mode: '3d',
      format: 'off',
      backend: 'manifold',
      depsSha256: 'sha_hinge_1',
      entryFile: 'hinge.scad',
      sourceCode: hingeCode,
      files: [{ path: 'hinge.scad', content: hingeCode, encoding: 'utf8' }],
      dataText: SAMPLE_OFF,
    });
    execFileSync('git', ['init'], { cwd: parentWs, stdio: 'pipe' });
    const hingeKey = computeModelKey({ filePath: subScad }).modelKey;
    const hingeProj = ctx.authorizedProjects.register(subScad);

    await router.handleRequest({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'migrate_history_metadata', modelKey: hingeKey, projectId: hingeProj },
      },
    });
    const subMigResp = out.messages().find((m) => m.id === 104) as { result?: { isError?: boolean } };
    assert.equal(subMigResp.result?.isError, false);
    assert.ok(
      existsSync(join(parentWs, WORKSPACE_HISTORY_DIR_NAME, hingeKey, 'manifest.json')),
      'migrate_history_metadata must adopt subdir .openscad_history into parent Git workspace'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R1 regressions: outside manifest.filePath ignored, updatedAt > clearedAt re-enables merge, and corrupt latestOk / error snapshots preserve source/', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openscad-hist-r1-edge-'));
  try {
    // 1. Outside-workspace manifest.filePath must be rejected by batch converter
    const ws = join(root, 'ws-confined');
    const outsideDir = join(root, 'outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'escape.scad');
    writeFileSync(outsideFile, 'cube(9);\n', 'utf8');
    const fakeKey = 'c'.repeat(64);
    const wsModelDir = join(ws, WORKSPACE_HISTORY_DIR_NAME, fakeKey);
    mkdirSync(join(wsModelDir, 'items'), { recursive: true });
    writeFileSync(
      join(wsModelDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        modelKey: fakeKey,
        canonicalId: `file:${outsideFile}`,
        displayName: 'escape.scad',
        filePath: outsideFile,
        isInline: false,
        nextIndex: 1,
        updatedAt: 1700000001000,
        iterations: [],
      }),
      'utf8'
    );
    const batchDry = await convertWorkspaceHistoryBatchAsync({
      workspaceRoot: ws,
      legacyDirs: [],
      dryRun: true,
    });
    const entry = batchDry.entries.find((e) => e.modelKey === fakeKey);
    assert.equal(entry?.filePath, undefined, 'manifest.filePath outside workspace must never be accepted as absEntry');

    // 2. updatedAt > clearedAt allows re-migration after new legacy activity
    const legacyDir = join(root, 'legacy-ts');
    const targetDir = join(root, 'target-ts');
    const scadPath = join(ws, 'renew.scad');
    writeFileSync(scadPath, 'cube(3);\n', 'utf8');
    const renewKey = writeLegacyV15Model(legacyDir, scadPath, 'renew.scad', [
      { id: 'iter_0001_aa00bb01', index: 1, timestamp: 1700005000000, sourceCode: 'cube(3);\n' },
    ]);
    const legacyStore = new IterationStore({ rootDir: legacyDir });
    const targetStore = new IterationStore({
      rootDir: targetDir,
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    // Tombstone older than legacy updatedAt (1700005000000) -> MUST NOT skip!
    await legacyStore.writeMigrationMarkerAsync(renewKey, {
      schemaVersion: 1,
      modelKey: renewKey,
      migratedToWorkspaceRoot: ws,
      migratedToModelKey: renewKey,
      migratedAt: 1700004000000,
      clearedAt: 1700004000000,
    });
    const resRenew = await targetStore.mergeModelFromStoreAsync(legacyStore, {
      sourceModelKey: renewKey,
      targetModelKey: renewKey,
      workspaceRoot: ws,
      allowMergeIntoExisting: true,
    });
    assert.equal(resRenew.changed, true, 'legacy entry updated after clearedAt must be allowed to merge');

    // 3. Corrupt latestOkId (v2) MUST NOT downgrade source/ to v1, and error snapshot in commitWorkspaceHistorySeriesAsync preserves source/
    const guardWs = join(root, 'guard-source');
    mkdirSync(guardWs, { recursive: true });
    execFileSync('git', ['init'], { cwd: guardWs, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: guardWs, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: guardWs, stdio: 'pipe' });
    const guardScad = join(guardWs, 'part.scad');
    writeFileSync(guardScad, 'cube(20);\n', 'utf8');
    const guardKey = computeModelKey({ filePath: guardScad }).modelKey;
    const guardStore = new IterationStore({
      rootDir: join(guardWs, WORKSPACE_HISTORY_DIR_NAME),
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    const gModelDir = join(guardWs, WORKSPACE_HISTORY_DIR_NAME, guardKey);
    mkdirSync(join(gModelDir, 'items'), { recursive: true });
    mkdirSync(join(gModelDir, 'source'), { recursive: true });
    writeFileSync(join(gModelDir, 'source', 'part.scad'), 'cube(20); // current v2\n', 'utf8');
    writeFileSync(
      join(gModelDir, 'items', 'iter_0001_aa11bb11.bundle.json'),
      JSON.stringify({ id: 'iter_0001_aa11bb11', entryFile: 'part.scad', sourceCode: 'cube(10); // old v1\n' }),
      'utf8'
    );
    writeFileSync(join(gModelDir, 'items', 'iter_0002_cc22dd22.bundle.json'), '{not-valid-json', 'utf8');
    writeFileSync(
      join(gModelDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        modelKey: guardKey,
        canonicalId: `file:${guardScad}`,
        displayName: 'part.scad',
        filePath: guardScad,
        isInline: false,
        nextIndex: 3,
        updatedAt: 1700006000000,
        iterations: [
          {
            id: 'iter_0001_aa11bb11',
            index: 1,
            label: 'v1',
            timestamp: 1700005000000,
            trigger: 'llm',
            status: 'ok',
            mode: '3d',
            format: 'off',
            backend: 'manifold',
            depsSha256: 'sha_v1',
            entryFile: 'part.scad',
            displayName: 'part.scad',
            hasCachedMesh: false,
            bundleFileName: 'iter_0001_aa11bb11.bundle.json',
            bundleBytesDisk: 80,
            meshBytesDisk: 0,
          },
          {
            id: 'iter_0002_cc22dd22',
            index: 2,
            label: 'v2',
            timestamp: 1700006000000,
            trigger: 'llm',
            status: 'ok',
            mode: '3d',
            format: 'off',
            backend: 'manifold',
            depsSha256: 'sha_v2',
            entryFile: 'part.scad',
            displayName: 'part.scad',
            hasCachedMesh: false,
            bundleFileName: 'iter_0002_cc22dd22.bundle.json',
            bundleBytesDisk: 20,
            meshBytesDisk: 0,
          },
        ],
      }),
      'utf8'
    );
    await guardStore.upgradeModelInPlaceAsync(guardKey, {
      workspaceRoot: guardWs,
      filePath: guardScad,
    });
    assert.equal(
      readFileSync(join(gModelDir, 'source', 'part.scad'), 'utf8'),
      'cube(20); // current v2\n',
      'corrupt latestOkId must NOT overwrite source/ with older v1'
    );

    const seriesRes = await commitWorkspaceHistorySeriesAsync({
      workspaceRoot: guardWs,
      modelKey: guardKey,
      snapshots: [
        {
          id: 'iter_0001_aa11bb11',
          label: 'v1',
          status: 'ok',
          entryFile: 'part.scad',
          files: [{ path: 'part.scad', content: 'cube(20); // current v2\n', encoding: 'utf8' }],
          bundleFileName: 'iter_0001_aa11bb11.bundle.json',
        },
        {
          id: 'iter_0003_ee33ff33',
          label: 'v3',
          status: 'error',
          entryFile: 'part.scad',
          files: [{ path: 'part.scad', content: 'syntax error!!!', encoding: 'utf8' }],
          bundleFileName: 'iter_0003_ee33ff33.bundle.json',
        },
      ],
    });
    assert.equal(seriesRes.ok, true);
    const headSource = execFileSync(
      'git',
      ['show', `HEAD:${WORKSPACE_HISTORY_DIR_NAME}/${guardKey}/source/part.scad`],
      { cwd: guardWs, encoding: 'utf8' }
    );
    assert.equal(
      headSource,
      'cube(20); // current v2\n',
      'error snapshot in commitWorkspaceHistorySeriesAsync must not overwrite source/'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

