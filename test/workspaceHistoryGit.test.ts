// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { computeModelKey, IterationStore } from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import { JsonRpcTransport, type JsonRpcRequest } from '../src/mcp-app/transport.ts';
import { disposeWasmPool } from '../src/mcp-app/wasmRuntime.ts';
import { clearWorkspaceDepsCaches } from '../src/mcp-app/workspaceDeps.ts';
import {
  WORKSPACE_HISTORY_DIR_NAME,
  WORKSPACE_HISTORY_README_NAME,
} from '../src/mcp-app/workspaceHistoryGit.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(REPO_ROOT, 'antigravity-plugin');
const HAS_WASM = existsSync(join(PLUGIN_DIR, 'wasm', 'openscad.wasm'));
const PREV_PLUGIN_ROOT = process.env.PLUGIN_ROOT;
process.env.PLUGIN_ROOT = PLUGIN_DIR;

function createInProcessMcp(dataDir: string) {
  const out = new PassThrough();
  const messages: Array<Record<string, unknown>> = [];
  let buf = '';
  out.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const defaultStore = new IterationStore({ rootDir: dataDir });
  const transport = new JsonRpcTransport({ output: out });
  const sctx = createServerContext({
    iterationStore: defaultStore,
    logger: new ServerLogger({ stderrMinLevel: null }),
  });
  const router = createMcpServerHandler({ transport, serverContext: sctx });
  const send = async (req: JsonRpcRequest) => router.handleRequest(req);
  return { send, messages, transport, defaultStore, sctx };
}

test('non-Git workspace auto-initializes Git repo, excludes .openscad_history in .git/info/exclude, writes README.md + plain JSON metadata, and commits on current branch', async (t) => {
  if (!HAS_WASM) {
    t.skip('OpenSCAD WASM binary not present');
    return;
  }
  clearWorkspaceDepsCaches();
  const tempRoot = mkdtempSync(join(tmpdir(), 'openscad-ws-git-init-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const wsDir = join(tempRoot, 'my-part');
  const dataDir = join(tempRoot, 'plugin-data');
  mkdirSync(wsDir, { recursive: true });
  const scadPath = join(wsDir, 'bracket.scad');
  writeFileSync(scadPath, 'w = 20;\ncube([w, 12, 8]);\n', 'utf8');

  const { send, messages, transport } = createInProcessMcp(dataDir);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });

  await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'preview_openscad',
      arguments: { filePath: scadPath, changeDescription: 'Initial 20mm bracket' },
    },
  });
  const r1 = messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; modelKey: string; iterationId: string };
  };
  assert.equal(r1.isError, false);
  assert.equal(r1.structuredContent.ok, true);
  const { modelKey, iterationId } = r1.structuredContent;

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: wsDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // 1. Git repository auto-created in workspace
  assert.equal(git(['rev-parse', '--is-inside-work-tree']), 'true');

  // 2. .git/info/exclude excludes .openscad_history/
  const excludeContent = readFileSync(join(wsDir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeContent, /^\.openscad_history\/$/m);

  // 3. .openscad_history/README.md exists and documents the layout
  const histDir = join(wsDir, WORKSPACE_HISTORY_DIR_NAME);
  const readmePath = join(histDir, WORKSPACE_HISTORY_README_NAME);
  assert.equal(existsSync(readmePath), true);
  const readmeText = readFileSync(readmePath, 'utf8');
  assert.match(readmeText, /manifest\.json/);
  assert.match(readmeText, /\.bundle\.json/);
  assert.match(readmeText, /\.git\/info\/exclude/);

  // 4. Metadata-only .bundle.json (NO inline sourceCode / NO .gz) in items/, plain .scad files in source/ and items/<id>/
  const itemsDir = join(histDir, modelKey, 'items');
  const sourceDir = join(histDir, modelKey, 'source');
  const cacheDir = join(histDir, modelKey, 'cache');
  const itemFiles = readdirSync(itemsDir);
  assert.ok(
    itemFiles.includes(`${iterationId}.bundle.json`),
    `expected plain .bundle.json in items/, got: ${JSON.stringify(itemFiles)}`
  );
  assert.ok(
    !itemFiles.some((f) => f.endsWith('.gz')),
    `items/ must not contain .gz metadata files, got: ${JSON.stringify(itemFiles)}`
  );
  const parsedBundle = JSON.parse(readFileSync(join(itemsDir, `${iterationId}.bundle.json`), 'utf8')) as {
    schemaVersion?: number;
    sourceCode?: string;
    externalFilesDir?: string;
    files?: Array<{ path: string; content?: string; external?: boolean }>;
    description: string;
  };
  assert.equal(parsedBundle.schemaVersion, 2);
  assert.equal(parsedBundle.sourceCode, undefined, '.bundle.json must NOT embed inline sourceCode');
  assert.equal(parsedBundle.externalFilesDir, iterationId);
  assert.equal(parsedBundle.files?.[0]?.path, 'bracket.scad');
  assert.equal(parsedBundle.files?.[0]?.external, true);
  assert.equal(parsedBundle.files?.[0]?.content, undefined, '.bundle.json must NOT embed inline file content');
  assert.equal(parsedBundle.description, 'Initial 20mm bracket');

  assert.match(readFileSync(join(sourceDir, 'bracket.scad'), 'utf8'), /w = 20/);
  assert.match(readFileSync(join(itemsDir, iterationId, 'bracket.scad'), 'utf8'), /w = 20/);

  const cacheFiles = readdirSync(cacheDir);
  assert.ok(cacheFiles.includes(`${iterationId}.off.gz`), 'derived mesh cache must live in cache/');

  // 5. Commit landed on the current branch with source/bracket.scad + metadata JSON (never cache/ or items/<id>/)
  const committedFiles = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD']).split('\n');
  assert.ok(committedFiles.includes('.openscad_history/README.md'));
  assert.ok(committedFiles.includes(`.openscad_history/${modelKey}/manifest.json`));
  assert.ok(committedFiles.includes(`.openscad_history/${modelKey}/source/bracket.scad`));
  assert.ok(committedFiles.includes(`.openscad_history/${modelKey}/items/${iterationId}.bundle.json`));
  assert.ok(
    !committedFiles.some((f) => f.includes('/cache/')),
    `derived mesh caches must never be committed: ${JSON.stringify(committedFiles)}`
  );
  assert.ok(
    !committedFiles.some((f) => f.includes(`/items/${iterationId}/`)),
    `untracked per-iteration local snapshot dirs must never be committed: ${JSON.stringify(committedFiles)}`
  );
  assert.match(git(['log', '-1', '--format=%s']), /openscad\(bracket\.scad\): v1/);

  // 5b. Modifying bracket.scad produces a clean native line-by-line git diff on source/bracket.scad!
  writeFileSync(scadPath, 'w = 28;\ncube([w, 12, 8]);\n', 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: {
      name: 'preview_openscad',
      arguments: { filePath: scadPath, changeDescription: 'Widen bracket to 28mm' },
    },
  });
  assert.equal((messages.find((m) => m.id === 22)?.result as { isError: boolean }).isError, false);
  const gitDiff = git(['diff', 'HEAD~1', 'HEAD', '--', `.openscad_history/${modelKey}/source/bracket.scad`]);
  assert.match(gitDiff, /^-w = 20;$/m, `expected native removed line in git diff:\n${gitDiff}`);
  assert.match(gitDiff, /^\+w = 28;$/m, `expected native added line in git diff:\n${gitDiff}`);

  // 5c. Fresh-clone recovery: deleting untracked items/<v1Id>/ and cache/<v1Id>.off.gz still recovers v1 from Git!
  rmSync(join(itemsDir, iterationId), { recursive: true, force: true });
  rmSync(join(cacheDir, `${iterationId}.off.gz`), { force: true });
  await send({
    jsonrpc: '2.0',
    id: 23,
    method: 'tools/call',
    params: { name: 'render_scad', arguments: { action: 'get_iteration', modelKey, iterationId } },
  });
  const hydratedV1 = messages.find((m) => m.id === 23)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; sourceCode: string; dataText?: string };
  };
  assert.equal(hydratedV1.isError, false);
  assert.equal(hydratedV1.structuredContent.ok, true);
  assert.match(hydratedV1.structuredContent.sourceCode, /w = 20/);
  assert.equal(existsSync(join(itemsDir, iterationId, 'bracket.scad')), true);

  // 6. git status has zero .openscad_history noise
  const statusLines = git(['status', '--porcelain']).split('\n').filter(Boolean);
  assert.ok(
    !statusLines.some((l) => l.includes('.openscad_history')),
    `git status must stay clean of .openscad_history entries: ${JSON.stringify(statusLines)}`
  );

  // 7. Server restart lookup with ONLY modelKey finds .openscad_history cleanly
  transport.dispose();
  const restarted = createInProcessMcp(dataDir);
  await restarted.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await restarted.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'render_scad', arguments: { action: 'list_iterations', modelKey } },
  });
  const listRes = restarted.messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    structuredContent: { iterations: Array<{ id: string }> };
  };
  assert.equal(listRes.isError, false);
  assert.ok(listRes.structuredContent.iterations.some((it) => it.id === iterationId));
  restarted.transport.dispose();
});

test('existing Git workspace reuses repo, preserves user staged files & HEAD baseline for diffs, and keeps git status clean on pins & clear_iterations', async (t) => {
  if (!HAS_WASM) {
    t.skip('OpenSCAD WASM binary not present');
    return;
  }
  clearWorkspaceDepsCaches();
  const tempRoot = mkdtempSync(join(tmpdir(), 'openscad-ws-git-existing-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const repoDir = join(tempRoot, 'repo');
  const dataDir = join(tempRoot, 'plugin-data');
  mkdirSync(repoDir, { recursive: true });

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();

  git(['init']);
  git(['config', 'user.email', 'user@example.com']);
  git(['config', 'user.name', 'CAD Author']);

  const scadPath = join(repoDir, 'enclosure.scad');
  const notesPath = join(repoDir, 'notes.txt');
  writeFileSync(scadPath, 'cube([10, 10, 10]);\n', 'utf8');
  writeFileSync(notesPath, 'draft v1\n', 'utf8');
  git(['add', 'enclosure.scad', 'notes.txt']);
  git(['commit', '-m', 'User baseline enclosure']);

  // User edits enclosure.scad (unstaged) and stages unrelated notes.txt
  writeFileSync(scadPath, 'cube([20, 10, 10]);\n', 'utf8');
  writeFileSync(notesPath, 'draft v2 staged\n', 'utf8');
  git(['add', 'notes.txt']);

  const { send, messages, transport } = createInProcessMcp(dataDir);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });

  await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'preview_openscad',
      arguments: { filePath: scadPath, changeDescription: 'Widen enclosure to 20mm' },
    },
  });
  const r1 = messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    structuredContent: {
      ok: boolean;
      modelKey: string;
      projectId: string;
      iterationId: string;
      timeline?: { hasGitHead: boolean; iterations: Array<{ id: string; description?: string }> };
    };
  };
  assert.equal(r1.isError, false);
  const { modelKey, projectId, iterationId } = r1.structuredContent;

  // User's staged notes.txt and unstaged enclosure.scad are completely untouched
  const statusAfterPreview = git(['status', '--porcelain']);
  assert.match(statusAfterPreview, /^M  notes\.txt$/m, 'user staged file must stay staged');
  assert.match(statusAfterPreview, /^ M enclosure\.scad$/m, 'user unstaged .scad edit must stay unstaged');
  assert.ok(!statusAfterPreview.includes('.openscad_history'));

  // HEAD:enclosure.scad still holds user's original committed baseline (10mm) and commit subject
  assert.equal(git(['show', 'HEAD:enclosure.scad']), 'cube([10, 10, 10]);');
  assert.equal(r1.structuredContent.timeline?.hasGitHead, true);
  const headEntry = r1.structuredContent.timeline?.iterations.find((it) => it.id === 'git_head');
  assert.equal(headEntry?.description, 'User baseline enclosure');

  // diff_openscad still sees real geometric delta (working 20mm vs HEAD 10mm)
  await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'diff_openscad', arguments: { filePath: scadPath } },
  });
  const diffRes = messages.find((m) => m.id === 3)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; diffStats?: { addedTriangles?: number } };
  };
  assert.equal(diffRes.isError, false);
  assert.ok((diffRes.structuredContent.diffStats?.addedTriangles ?? 0) > 0);

  const commitCountAfterV1 = Number(git(['rev-list', '--count', 'HEAD']));

  // save_pins stores draft pins locally WITHOUT creating a Git commit or dirtying git status
  await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'save_pins',
        modelKey,
        projectId,
        pins: [
          {
            uid: 'pin_1',
            number: 1,
            point: [10, 5, 5],
            normal: [0, 0, 1],
            faceLabel: 'Top',
            note: 'Widen boss by 4mm',
            priorTurn: false,
            iterationId,
            iterationLabel: 'v1',
          },
          {
            uid: 'pin_2',
            number: 2,
            point: [0, 5, 5],
            normal: [-1, 0, 0],
            faceLabel: 'Left',
            note: 'Add fillet on left wall',
            priorTurn: false,
            iterationId,
            iterationLabel: 'v1',
          },
        ],
      },
    },
  });
  assert.equal((messages.find((m) => m.id === 4)?.result as { isError: boolean }).isError, false);
  assert.equal(
    Number(git(['rev-list', '--count', 'HEAD'])),
    commitCountAfterV1,
    'save_pins must NOT create a Git commit'
  );
  assert.ok(!git(['status', '--porcelain']).includes('.openscad_history'));

  // Re-rendering unchanged code (dedup) creates ZERO Git commits and leaves active pins unconsumed
  await send({
    jsonrpc: '2.0',
    id: 41,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: { filePath: scadPath } },
  });
  assert.equal(
    Number(git(['rev-list', '--count', 'HEAD'])),
    commitCountAfterV1,
    'deduplicated re-render must NOT create a Git commit'
  );

  // Rendering a syntax error creates ZERO Git commits and does NOT consume active pins
  writeFileSync(scadPath, 'cube([20, 10, 10;\n', 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: { filePath: scadPath } },
  });
  assert.equal(
    Number(git(['rev-list', '--count', 'HEAD'])),
    commitCountAfterV1,
    'failed/error render must NOT create a Git commit'
  );

  // Simulate an older plugin version that had tracked pins.json in Git so we verify it gets untracked cleanly
  const pinsRelPath = `.openscad_history/${modelKey}/pins.json`;
  git(['add', '-f', '--', pinsRelPath]);
  git(['commit', '--only', '--no-verify', '-m', 'legacy: tracked pins.json', '--', pinsRelPath]);
  const commitCountBeforeV2 = Number(git(['rev-list', '--count', 'HEAD']));

  // Now the LLM returns with the actual model modification -> commits ONCE with triggeringPins stored in bundle!
  writeFileSync(scadPath, 'cube([24, 10, 10]);\n', 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 43,
    method: 'tools/call',
    params: {
      name: 'preview_openscad',
      arguments: { filePath: scadPath, changeDescription: 'Widen boss and add fillet' },
    },
  });
  const rV2 = messages.find((m) => m.id === 43)?.result as {
    isError: boolean;
    structuredContent: {
      iterationId: string;
      timeline?: {
        iterations: Array<{ id: string; label: string; triggeringPinCount?: number }>;
        persistedPins?: Array<{ uid: string; priorTurn: boolean }>;
      };
    };
  };
  assert.equal(rV2.isError, false);
  const v2Id = rV2.structuredContent.iterationId;
  assert.equal(
    Number(git(['rev-list', '--count', 'HEAD'])),
    commitCountBeforeV2 + 1,
    'successful model change must create exactly 1 Git commit'
  );
  assert.match(git(['log', '-1', '--format=%s']), /Widen boss and add fillet \(2 pins\)/);

  // Verify triggeringPins are stored inside v2's plain JSON bundle and pins.json is untracked (but still on disk)
  const v2Bundle = JSON.parse(
    readFileSync(join(repoDir, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items', `${v2Id}.bundle.json`), 'utf8')
  ) as { triggeringPins?: Array<{ uid: string; note: string; priorTurn: boolean }> };
  assert.equal(v2Bundle.triggeringPins?.length, 2);
  assert.equal(v2Bundle.triggeringPins?.[0]?.note, 'Widen boss by 4mm');
  assert.equal(v2Bundle.triggeringPins?.[1]?.note, 'Add fillet on left wall');
  const v2Summary = rV2.structuredContent.timeline?.iterations.find((it) => it.id === v2Id);
  assert.equal(v2Summary?.triggeringPinCount, 2);

  // pins.json is no longer tracked in Git, still exists on disk with priorTurn=true, and edits keep git status clean
  assert.equal(git(['ls-files', '--', pinsRelPath]), '');
  assert.equal(existsSync(join(repoDir, pinsRelPath)), true);
  assert.equal(rV2.structuredContent.timeline?.persistedPins?.every((p) => p.priorTurn), true);
  assert.ok(!git(['status', '--porcelain']).includes('.openscad_history'));

  // Subsequent model modification with NO new pins does NOT re-attach old prior-turn pins
  writeFileSync(scadPath, 'cube([24, 14, 10]);\n', 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 44,
    method: 'tools/call',
    params: {
      name: 'preview_openscad',
      arguments: { filePath: scadPath, changeDescription: 'Increase depth to 14mm' },
    },
  });
  const rV3 = messages.find((m) => m.id === 44)?.result as {
    isError: boolean;
    structuredContent: { iterationId: string };
  };
  assert.equal(rV3.isError, false);
  const v3Bundle = JSON.parse(
    readFileSync(
      join(repoDir, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items', `${rV3.structuredContent.iterationId}.bundle.json`),
      'utf8'
    )
  ) as { triggeringPins?: unknown[] };
  assert.equal(v3Bundle.triggeringPins, undefined, 'prior-turn pins must not be duplicated onto unrelated iterations');

  // clear_iterations commits tracked deletions cleanly
  await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'render_scad', arguments: { action: 'clear_iterations', modelKey, projectId } },
  });
  assert.equal((messages.find((m) => m.id === 5)?.result as { isError: boolean }).isError, false);
  assert.ok(!git(['status', '--porcelain']).includes('.openscad_history'));

  transport.dispose();
});

test('existing legacy PLUGIN_DATA/iterations history migrates seamlessly into workspace .openscad_history as plain JSON and commits to Git', async (t) => {
  if (!HAS_WASM) {
    t.skip('OpenSCAD WASM binary not present');
    return;
  }
  clearWorkspaceDepsCaches();
  const tempRoot = mkdtempSync(join(tmpdir(), 'openscad-ws-git-migrate-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const wsDir = join(tempRoot, 'legacy-project');
  const dataDir = join(tempRoot, 'plugin-data');
  mkdirSync(wsDir, { recursive: true });
  const scadPath = join(wsDir, 'gear.scad');
  writeFileSync(scadPath, 'teeth = 12;\ncylinder(r=teeth, h=5);\n', 'utf8');

  // Seed legacy history in PLUGIN_DATA/iterations (gzipped .bundle.json.gz)
  const legacyStore = new IterationStore({ rootDir: dataDir });
  const legacyRec = legacyStore.recordIteration({
    filePath: scadPath,
    displayName: 'gear.scad',
    trigger: 'llm',
    status: 'ok',
    mode: '3d',
    format: 'off',
    backend: 'manifold',
    depsSha256: 'a'.repeat(64),
    entryFile: 'gear.scad',
    sourceCode: 'teeth = 10;\ncylinder(r=teeth, h=5);\n',
    files: [{ path: 'gear.scad', content: 'teeth = 10;\ncylinder(r=teeth, h=5);\n', encoding: 'utf8' }],
    description: 'Legacy v1 10-tooth gear',
    dataText: 'OFF\n0 0 0\n',
  });
  legacyStore.savePins(legacyRec.modelKey, [
    {
      id: 'legacy-pin',
      number: 1,
      point: [1, 2, 3],
      normal: [0, 0, 1],
      note: 'Keep legacy pin',
      iterationId: legacyRec.iteration.id,
      iterationLabel: 'v1',
    },
  ]);

  const { send, messages, transport } = createInProcessMcp(dataDir);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: { filePath: scadPath, changeDescription: 'Increase to 12 teeth' } },
  });
  const res = messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    structuredContent: {
      modelKey: string;
      timeline?: { iterations: Array<{ label: string; description?: string }>; persistedPins?: Array<{ note: string }> };
    };
  };
  assert.equal(res.isError, false);
  const modelKey = computeModelKey({ filePath: scadPath }).modelKey;
  assert.equal(res.structuredContent.modelKey, modelKey);

  // Both legacy v1 and new v2 exist in .openscad_history as plain .bundle.json + pins preserved!
  const iters = res.structuredContent.timeline?.iterations.filter((it) => it.label !== 'HEAD') ?? [];
  assert.equal(iters.length, 2, `expected migrated v1 + new v2, got: ${JSON.stringify(iters)}`);
  assert.equal(iters[0].description, 'Legacy v1 10-tooth gear');
  assert.equal(iters[1].description, 'Increase to 12 teeth');
  assert.equal(res.structuredContent.timeline?.persistedPins?.[0]?.note, 'Keep legacy pin');

  const itemsDir = join(wsDir, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'items');
  const sourceDir = join(wsDir, WORKSPACE_HISTORY_DIR_NAME, modelKey, 'source');
  const itemFiles = readdirSync(itemsDir);
  assert.equal(itemFiles.filter((f) => f.endsWith('.bundle.json')).length, 2);
  assert.equal(itemFiles.filter((f) => f.endsWith('.gz')).length, 0);

  // Migrated v1 bundle has NO inline sourceCode and wrote plain gear.scad outside JSON
  const migratedV1Bundle = JSON.parse(
    readFileSync(join(itemsDir, `${legacyRec.iteration.id}.bundle.json`), 'utf8')
  ) as { sourceCode?: string };
  assert.equal(migratedV1Bundle.sourceCode, undefined);
  assert.match(readFileSync(join(itemsDir, legacyRec.iteration.id, 'gear.scad'), 'utf8'), /teeth = 10/);
  assert.match(readFileSync(join(sourceDir, 'gear.scad'), 'utf8'), /teeth = 12/);

  transport.dispose();
});

test.after(async () => {
  await disposeWasmPool();
  if (PREV_PLUGIN_ROOT === undefined) delete process.env.PLUGIN_ROOT;
  else process.env.PLUGIN_ROOT = PREV_PLUGIN_ROOT;
});
