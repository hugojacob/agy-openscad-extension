// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  extractOpenScadTopLevelSymbols,
  parseOpenScadLogLine,
} from '../src/shared/openscadParser.ts';
import { evaluateScadDiff } from '../src/mcp-app/diffService.ts';
import {
  clearGitRefBundleCache,
  getGitRefBundleCacheStats,
  loadGitRefBundleAsync,
  resolveGitHeadSummaryAsync,
} from '../src/mcp-app/gitSource.ts';
import { IterationStore } from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import { evaluateScad } from '../src/mcp-app/previewService.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import { findToolDefinition } from '../src/mcp-app/toolsSchema.ts';
import { JsonRpcTransport, type JsonRpcRequest } from '../src/mcp-app/transport.ts';
import { disposeWasmPool } from '../src/mcp-app/wasmRuntime.ts';
import {
  clearWorkspaceDepsCaches,
  collectExternalLibraryFilesAsync,
  collectWorkspaceProjectBundleAsync,
  discoverLibraryRootsAsync,
  listOpenScadLibrariesAsync,
  resolveWorkspaceRootAsync,
} from '../src/mcp-app/workspaceDeps.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(REPO_ROOT, 'antigravity-plugin');
const HAS_WASM = existsSync(join(PLUGIN_DIR, 'wasm', 'openscad.wasm'));
const PREV_PLUGIN_ROOT = process.env.PLUGIN_ROOT;
process.env.PLUGIN_ROOT = PLUGIN_DIR;

/**
 * Builds a valid binary STL (12-triangle axis-aligned box) whose 80-byte header intentionally
 * includes non-UTF-8 byte sequences (0xFF, 0xFE, 0x80, 0x00) to verify binary-safe Git reads.
 */
function buildBinaryStlCube(size: number, offsetZ = 0): Buffer {
  const s = size;
  const z0 = offsetZ;
  const z1 = offsetZ + s;
  // 12 triangles forming a closed CCW box [0..s] x [0..s] x [z0..z1]
  const tris: Array<[[number, number, number], [number, number, number], [number, number, number], [number, number, number]]> = [
    // Bottom (z=z0, normal 0,0,-1)
    [[0, 0, -1], [0, 0, z0], [0, s, z0], [s, s, z0]],
    [[0, 0, -1], [0, 0, z0], [s, s, z0], [s, 0, z0]],
    // Top (z=z1, normal 0,0,1)
    [[0, 0, 1], [0, 0, z1], [s, s, z1], [0, s, z1]],
    [[0, 0, 1], [0, 0, z1], [s, 0, z1], [s, s, z1]],
    // Front (y=0, normal 0,-1,0)
    [[0, -1, 0], [0, 0, z0], [s, 0, z0], [s, 0, z1]],
    [[0, -1, 0], [0, 0, z0], [s, 0, z1], [0, 0, z1]],
    // Back (y=s, normal 0,1,0)
    [[0, 1, 0], [0, s, z0], [s, s, z1], [s, s, z0]],
    [[0, 1, 0], [0, s, z0], [0, s, z1], [s, s, z1]],
    // Left (x=0, normal -1,0,0)
    [[-1, 0, 0], [0, 0, z0], [0, 0, z1], [0, s, z1]],
    [[-1, 0, 0], [0, 0, z0], [0, s, z1], [0, s, z0]],
    // Right (x=s, normal 1,0,0)
    [[1, 0, 0], [s, 0, z0], [s, s, z1], [s, 0, z1]],
    [[1, 0, 0], [s, 0, z0], [s, s, z0], [s, s, z1]],
  ];

  const buf = Buffer.alloc(84 + tris.length * 50, 0);
  // Deliberately non-UTF-8 bytes in binary STL header to catch accidental UTF-8 string decoding
  buf[0] = 0xff;
  buf[1] = 0xfe;
  buf[2] = 0x80;
  buf[3] = 0x81;
  buf.write('BINARY_STL_TEST', 4, 'ascii');
  buf.writeUInt32LE(tris.length, 80);

  let off = 84;
  for (const [n, v1, v2, v3] of tris) {
    for (const vec of [n, v1, v2, v3]) {
      buf.writeFloatLE(vec[0], off);
      buf.writeFloatLE(vec[1], off + 4);
      buf.writeFloatLE(vec[2], off + 8);
      off += 12;
    }
    buf.writeUInt16LE(0, off);
    off += 2;
  }
  return buf;
}

function initTempGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
}

test('extractOpenScadTopLevelSymbols and parseOpenScadLogLine isLibrary tagging handle edge cases cleanly', () => {
  const scad = [
    '// module commented_out(a=1) {}',
    '/* block comment',
    '   function hidden_in_comment(x) = x;',
    '*/',
    'msg = "module in_string(z) { function also_in_string() = 1; }";',
    'module rounded_box(',
    '  size = [10, 10, 10],',
    '  r = 1 // corner radius',
    ') {',
    '  module nested_helper(k) { cube(k); }',
    '  function nested_fn(v) = v * 2;',
    '  nested_helper(size);',
    '}',
    '',
    'function calc_clearance(nozzle = 0.4, snug = true) =',
    '  snug ? nozzle * 0.4 : nozzle * 0.75;',
  ].join('\n');

  const syms = extractOpenScadTopLevelSymbols(scad);
  assert.deepEqual(syms, [
    {
      kind: 'module',
      name: 'rounded_box',
      signature: 'module rounded_box(size = [10, 10, 10], r = 1)',
      line: 6,
    },
    {
      kind: 'function',
      name: 'calc_clearance',
      signature: 'function calc_clearance(nozzle = 0.4, snug = true)',
      line: 15,
    },
  ]);

  const libWarn = parseOpenScadLogLine(
    'WARNING: Ignoring unknown variable "foo" in file /libs/BOSL2/std.scad, line 42'
  );
  assert.equal(libWarn?.isLibrary, true);
  assert.equal(libWarn?.file, 'BOSL2/std.scad');
  assert.equal(libWarn?.line, 42);

  const wsLibsWarn = parseOpenScadLogLine(
    'WARNING: Ignoring unknown variable "bar" in file /work/libs/local.scad, line 9'
  );
  assert.equal(wsLibsWarn?.isLibrary, undefined);
  assert.equal(wsLibsWarn?.file, 'libs/local.scad');
  assert.equal(wsLibsWarn?.line, 9);
});

test('workspace-root resolution supports parent/sibling includes, blocks symlink escapes, and mounts project fonts', async (t) => {
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-i40-ws-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-i40-out-'));
  t.after(async () => {
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  initTempGitRepo(tmpDir);
  mkdirSync(join(tmpDir, 'parts'), { recursive: true });
  mkdirSync(join(tmpDir, 'common'), { recursive: true });
  mkdirSync(join(tmpDir, 'assets'), { recursive: true });
  mkdirSync(join(tmpDir, 'fonts'), { recursive: true });

  writeFileSync(join(outsideDir, 'secret.scad'), 'secret_val = 999;\n', 'utf8');
  symlinkSync(join(outsideDir, 'secret.scad'), join(tmpDir, 'common', 'escape.scad'));

  writeFileSync(join(tmpDir, 'common', 'params.scad'), 'box_w = 18;\nbox_h = 12;\n', 'utf8');
  writeFileSync(
    join(tmpDir, 'assets', 'shape.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    'utf8'
  );
  const entryPath = join(tmpDir, 'parts', 'box.scad');
  writeFileSync(
    entryPath,
    [
      'include <../common/params.scad>',
      'include <../common/escape.scad>',
      'module demo() { cube([box_w, box_w, box_h]); }',
      'demo();',
    ].join('\n'),
    'utf8'
  );

  // Copy a real TTF font if available so we also verify project font discovery
  const bundledFont = join(PLUGIN_DIR, 'fonts', 'DejaVuSans.ttf');
  if (existsSync(bundledFont)) {
    copyFileSync(bundledFont, join(tmpDir, 'fonts', 'ProjectDemo.ttf'));
  }

  const wsRoot = await resolveWorkspaceRootAsync(entryPath);
  assert.equal(wsRoot, execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: tmpDir, encoding: 'utf8' }).trim());

  const bundle = await collectWorkspaceProjectBundleAsync(entryPath, { includeOsDefaults: false });
  assert.equal(bundle.entryFile, 'parts/box.scad');
  const paths = bundle.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['common/params.scad', 'parts/box.scad']);
  assert.ok(!paths.includes('common/escape.scad'), 'symlink escape outside realRoot must be blocked');
  if (existsSync(bundledFont)) {
    assert.equal(bundle.projectFonts.length, 1);
    assert.equal(bundle.projectFonts[0].path, 'fonts/ProjectDemo.ttf');
  }

  if (HAS_WASM) {
    // Remove escape include for clean live render of parent-relative ../common/params.scad
    writeFileSync(
      entryPath,
      'include <../common/params.scad>\ncube([box_w, 14, box_h]);\n',
      'utf8'
    );
    const res = await evaluateScad({
      filePath: entryPath,
      serverContext: createServerContext({ logger: new ServerLogger({ stderrMinLevel: null }) }),
    });
    assert.equal(res.isError, false, `live render failed: ${JSON.stringify(res.structuredContent)}`);
    const sc = res.structuredContent as { bounds?: { size: number[] }; displayName?: string };
    assert.equal(sc.displayName, 'box.scad');
    assert.deepEqual(sc.bounds?.size.map((n) => Math.round(n)), [18, 14, 12]);
  }
});

test('OPENSCADPATH and .openscad-libs.json lazily mount transitive libraries in preview_openscad and render_scad', async (t) => {
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-i40-libs-'));
  const libEnvRoot = join(tmpDir, 'env-libs');
  const wsDir = join(tmpDir, 'project');
  const libCfgRoot = join(wsDir, 'cfg-libs');
  const prevOpenScadPath = process.env.OPENSCADPATH;
  const prevPluginRoot = process.env.PLUGIN_ROOT;
  t.after(async () => {
    if (prevOpenScadPath === undefined) delete process.env.OPENSCADPATH;
    else process.env.OPENSCADPATH = prevOpenScadPath;
    if (prevPluginRoot === undefined) delete process.env.PLUGIN_ROOT;
    else process.env.PLUGIN_ROOT = prevPluginRoot;
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  mkdirSync(join(libEnvRoot, 'MyBOSL'), { recursive: true });
  mkdirSync(join(libCfgRoot, 'CfgLib'), { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  writeFileSync(
    join(libEnvRoot, 'MyBOSL', 'std.scad'),
    'include <shapes.scad>\n',
    'utf8'
  );
  writeFileSync(
    join(libEnvRoot, 'MyBOSL', 'shapes.scad'),
    'module my_cuboid(sz=[10,10,10]) { echo(unknown_lib_var); cube(sz); }\nfunction my_scale(x) = x * 2;\n',
    'utf8'
  );
  writeFileSync(
    join(libEnvRoot, 'MyBOSL', 'unused.scad'),
    'module never_loaded() { sphere(99); }\n',
    'utf8'
  );
  writeFileSync(
    join(libCfgRoot, 'CfgLib', 'extra.scad'),
    'module cfg_peg(h=5) { cylinder(h=h, r=2, $fn=16); }\n',
    'utf8'
  );
  writeFileSync(
    join(wsDir, '.openscad-libs.json'),
    JSON.stringify({ paths: ['./cfg-libs'] }),
    'utf8'
  );

  const roots = await discoverLibraryRootsAsync(wsDir, {
    envOpenScadPath: libEnvRoot,
    includeOsDefaults: false,
  });
  assert.ok(roots.some((r) => r.source === 'env' && r.path.endsWith('env-libs')));
  assert.ok(roots.some((r) => r.source === 'config' && r.path.endsWith('cfg-libs')));

  const ext = await collectExternalLibraryFilesAsync(
    [{ path: 'main.scad', content: 'include <MyBOSL/std.scad>\nmy_cuboid([12, 8, 6]);\n', encoding: 'utf8' }],
    wsDir,
    { envOpenScadPath: libEnvRoot, includeOsDefaults: false }
  );
  const libPaths = ext.libraryFiles.map((f) => f.path).sort();
  assert.deepEqual(libPaths, ['MyBOSL/shapes.scad', 'MyBOSL/std.scad']);
  assert.ok(!libPaths.includes('MyBOSL/unused.scad'), 'unused library files must not be mounted');

  if (HAS_WASM) {
    process.env.OPENSCADPATH = libEnvRoot;
    process.env.PLUGIN_ROOT = PLUGIN_DIR;
    const entry = join(wsDir, 'model.scad');
    writeFileSync(
      entry,
      'include <MyBOSL/std.scad>\nuse <CfgLib/extra.scad>\nmy_cuboid([my_scale(7), 9, 5]);\ntranslate([20,0,0]) cfg_peg(5);\n',
      'utf8'
    );

    const ctx = createServerContext({ logger: new ServerLogger({ stderrMinLevel: null }) });
    // 1. preview_openscad (file-backed with both OPENSCADPATH + .openscad-libs.json)
    const fileRes = await evaluateScad({ filePath: entry, serverContext: ctx });
    assert.equal(fileRes.isError, false, `file preview failed: ${JSON.stringify(fileRes.structuredContent)}`);
    const fileSc = fileRes.structuredContent as {
      bounds?: { size: number[] };
      logs?: Array<{ isLibrary?: boolean; file?: string }>;
    };
    assert.equal(Math.round(fileSc.bounds?.size[2] ?? 0), 5);
    assert.ok(
      (fileSc.logs ?? []).some((l) => l.isLibrary === true && l.file === 'MyBOSL/shapes.scad'),
      'warnings from /libs/ must be tagged with isLibrary: true'
    );

    // 2. Direct inline / view_scad_file path (render_scad({ code }))
    const inlineRes = await evaluateScad({
      code: 'include <MyBOSL/std.scad>\nmy_cuboid([15, 11, 7]);\n',
      displayName: 'direct_open.scad',
      serverContext: ctx,
    });
    assert.equal(inlineRes.isError, false, `inline render failed: ${JSON.stringify(inlineRes.structuredContent)}`);
    const inlineSc = inlineRes.structuredContent as { bounds?: { size: number[] } };
    assert.deepEqual(inlineSc.bounds?.size.map((n) => Math.round(n)), [15, 11, 7]);
  }
});

test('.openscad-libs.json rejects workspace escapes, forbidden roots, disallowed extensions, and local-shadowed seedFiles', async (t) => {
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-m2-m20-'));
  const outsideLib = join(tmpDir, 'outside-lib');
  const envLib = join(tmpDir, 'env-lib');
  const wsDir = join(tmpDir, 'project');
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  mkdirSync(outsideLib, { recursive: true });
  mkdirSync(envLib, { recursive: true });
  mkdirSync(join(wsDir, 'in-ws-libs'), { recursive: true });
  writeFileSync(join(outsideLib, 'secret.scad'), 'module leaked() { cube(1); }\n', 'utf8');
  writeFileSync(join(envLib, 'utils.scad'), 'module from_env() { cube(99); }\n', 'utf8');
  writeFileSync(join(envLib, 'secret.key'), 'TOP_SECRET_KEY_MATERIAL\n', 'utf8');
  writeFileSync(join(wsDir, 'in-ws-libs', 'ok.scad'), 'module ok_part() { cube(5); }\n', 'utf8');
  writeFileSync(
    join(wsDir, '.openscad-libs.json'),
    JSON.stringify({ paths: ['/', '/etc', '../outside-lib', outsideLib, './in-ws-libs'] }),
    'utf8'
  );

  const roots = await discoverLibraryRootsAsync(wsDir, {
    envOpenScadPath: `/:${'/etc'}:${envLib}`,
    includeOsDefaults: false,
  });
  const rootPaths = roots.map((r) => r.path);
  assert.ok(!rootPaths.includes('/'), 'filesystem root must never be accepted as library root');
  assert.ok(!rootPaths.some((p) => p === '/etc' || p === '/private/etc'), '/etc must never be accepted');
  assert.ok(!rootPaths.some((p) => p.endsWith('outside-lib')), '.openscad-libs.json must not escape workspace');
  assert.ok(rootPaths.some((p) => p.endsWith('in-ws-libs')), 'in-workspace config lib must be accepted');
  assert.ok(rootPaths.some((p) => p.endsWith('env-lib')), 'safe env lib must be accepted');

  // Extension allowlist + two-pass seedFiles (local utils.scad listed AFTER main.scad must not mount env-lib/utils.scad)
  const ext = await collectExternalLibraryFilesAsync(
    [
      {
        path: 'main.scad',
        content: 'include <utils.scad>\ninclude <secret.key>\ninclude <ok.scad>\n',
        encoding: 'utf8',
      },
      {
        path: 'utils.scad',
        content: 'module local_util() { cube(2); }\n',
        encoding: 'utf8',
      },
    ],
    wsDir,
    { envOpenScadPath: envLib, includeOsDefaults: false }
  );
  const mounted = ext.libraryFiles.map((f) => f.path);
  assert.ok(!mounted.includes('utils.scad'), 'local seedFile must not be shadowed/mounted from external libs');
  assert.ok(!mounted.includes('secret.key'), 'disallowed file extension must not be mounted from external libs');
  assert.ok(mounted.includes('ok.scad'), 'allowed in-workspace config .scad lib must be mounted');
});

test('diff_openscad resolves transitive Git dependencies and binary STL assets without UTF-8 corruption', async (t) => {
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-i40-git-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  initTempGitRepo(tmpDir);
  mkdirSync(join(tmpDir, 'parts'), { recursive: true });
  mkdirSync(join(tmpDir, 'common'), { recursive: true });
  mkdirSync(join(tmpDir, 'assets'), { recursive: true });

  const binaryStl = buildBinaryStlCube(8, 0);
  writeFileSync(join(tmpDir, 'assets', 'peg.stl'), binaryStl);
  writeFileSync(join(tmpDir, 'common', 'dims.scad'), 'base_h = 10;\n', 'utf8');
  const entryPath = join(tmpDir, 'parts', 'assembly.scad');
  writeFileSync(
    entryPath,
    [
      'include <../common/dims.scad>',
      'union() {',
      '  cube([20, 20, base_h]);',
      '  translate([6, 6, base_h]) import("../assets/peg.stl");',
      '}',
    ].join('\n'),
    'utf8'
  );

  execFileSync('git', ['add', '.'], { cwd: tmpDir });
  execFileSync('git', ['commit', '-q', '-m', 'Initial assembly with binary STL'], { cwd: tmpDir });

  // Modify ONLY the included helper file ../common/dims.scad (do NOT edit parts/assembly.scad)
  writeFileSync(join(tmpDir, 'common', 'dims.scad'), 'base_h = 22;\n', 'utf8');

  const gitBundle = await loadGitRefBundleAsync(entryPath, 'HEAD');
  assert.equal(gitBundle.ok, true);
  if (!gitBundle.ok) return;

  assert.equal(gitBundle.entryFile, 'parts/assembly.scad');
  const gitDims = gitBundle.files.find((f) => f.path === 'common/dims.scad');
  assert.equal(gitDims?.content, 'base_h = 10;\n', 'Git HEAD bundle must fetch helper file at HEAD');

  const gitStl = gitBundle.files.find((f) => f.path === 'assets/peg.stl');
  assert.equal(gitStl?.encoding, 'base64', 'binary STL must be encoded as base64');
  assert.ok(
    Buffer.from(gitStl!.content, 'base64').equals(binaryStl),
    'binary STL fetched from Git HEAD must match committed bytes exactly with zero UTF-8 corruption'
  );

  if (HAS_WASM) {
    const diffRes = await evaluateScadDiff({
      filePath: entryPath,
      ref: 'HEAD',
      serverContext: createServerContext({ logger: new ServerLogger({ stderrMinLevel: null }) }),
    });
    assert.equal(diffRes.isError, false, `diff failed: ${JSON.stringify(diffRes.structuredContent)}`);
    const sc = diffRes.structuredContent as {
      diffStats?: {
        currentSize: number[];
        headSize: number[];
        deltaSize: number[];
        addedTriangles?: number;
      };
    };
    assert.ok(sc.diffStats, 'expected diffStats');
    // HEAD total Z = 10 + 8 = 18; Working total Z = 22 + 8 = 30 -> delta Z = +12
    assert.equal(Math.round(sc.diffStats.headSize[2]), 18);
    assert.equal(Math.round(sc.diffStats.currentSize[2]), 30);
    assert.equal(Math.round(sc.diffStats.deltaSize[2]), 12);
    assert.ok((sc.diffStats.addedTriangles ?? 0) > 0, 'helper-file edit must produce non-zero added geometry');
  }

  // Verify clear console warning when a dependency referenced at HEAD is untracked at HEAD
  writeFileSync(join(tmpDir, 'common', 'untracked_note.scad'), 'extra_w = 2;\n', 'utf8');
  writeFileSync(
    entryPath,
    'include <../common/dims.scad>\ninclude <../common/untracked_note.scad>\ncube([20 + extra_w, 20, base_h]);\n',
    'utf8'
  );
  execFileSync('git', ['add', 'parts/assembly.scad'], { cwd: tmpDir });
  execFileSync('git', ['commit', '-q', '-m', 'Reference untracked helper'], { cwd: tmpDir });

  const untrackedBundle = await loadGitRefBundleAsync(entryPath, 'HEAD');
  assert.equal(untrackedBundle.ok, true);
  if (untrackedBundle.ok) {
    assert.ok(
      untrackedBundle.warnings.some((w) => /untracked_note\.scad/.test(w) && /untracked at Git HEAD/i.test(w)),
      `expected untracked dependency warning, got: ${JSON.stringify(untrackedBundle.warnings)}`
    );
  }
});

test('list_openscad_libraries tool discovers libraries and returns real module/function signatures with file:line via MCP router', async (t) => {
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-i40-list-'));
  const prevOpenScadPath = process.env.OPENSCADPATH;
  t.after(() => {
    if (prevOpenScadPath === undefined) delete process.env.OPENSCADPATH;
    else process.env.OPENSCADPATH = prevOpenScadPath;
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  mkdirSync(join(tmpDir, 'BOSL2'), { recursive: true });
  mkdirSync(join(tmpDir, 'MCAD'), { recursive: true });
  writeFileSync(
    join(tmpDir, 'BOSL2', 'std.scad'),
    [
      '// BOSL2 standard entry',
      'module cuboid(size, chamfer=0, rounding=0) { cube(size); }',
      'function _internal_helper(x) = x;',
      'function lerp(a, b, u) = (1 - u) * a + u * b;',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(tmpDir, 'MCAD', 'gears.scad'),
    'module spur_gear(teeth=20, module_val=1) { cylinder(r=teeth/2, h=4); }\n',
    'utf8'
  );

  // Verify schema annotations & outputSchema
  const toolDef = findToolDefinition('list_openscad_libraries');
  assert.ok(toolDef);
  assert.deepEqual(toolDef.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.equal(toolDef.outputSchema.type, 'object');

  // Direct API check (isolated from OS default libraries)
  const direct = await listOpenScadLibrariesAsync({
    envOpenScadPath: tmpDir,
    includeOsDefaults: false,
    library: 'BOSL2',
    query: 'cuboid',
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.libraries.length, 1);
  assert.equal(direct.libraries[0].name, 'BOSL2');
  assert.deepEqual(direct.libraries[0].entryFiles, ['BOSL2/std.scad']);
  assert.deepEqual(direct.symbols, [
    {
      library: 'BOSL2',
      kind: 'module',
      name: 'cuboid',
      signature: 'module cuboid(size, chamfer=0, rounding=0)',
      file: 'BOSL2/std.scad',
      line: 2,
    },
  ]);

  // Full MCP JSON-RPC router check with progressToken
  process.env.OPENSCADPATH = tmpDir;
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
  const transport = new JsonRpcTransport({ output: out });
  const ctx = createServerContext({ logger: new ServerLogger({ stderrMinLevel: null }) });
  const router = createMcpServerHandler({ transport, serverContext: ctx });

  const send = async (req: JsonRpcRequest) => router.handleRequest(req);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'list_openscad_libraries',
      arguments: { query: 'spur_gear' },
      _meta: { progressToken: 'tok-lib-1' },
    },
  });

  const resp = messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    content: Array<{ text: string }>;
    structuredContent: {
      libraries: Array<{ name: string }>;
      symbols: Array<{ name: string; file: string; line: number; signature: string }>;
    };
  };
  assert.equal(resp.isError, false);
  assert.match(resp.content[0].text, /spur_gear/);
  assert.match(resp.content[0].text, /MCAD\/gears\.scad:1/);
  assert.ok(resp.structuredContent.symbols.some((s) => s.name === 'spur_gear' && s.file === 'MCAD/gears.scad' && s.line === 1));
  assert.ok(
    messages.some((m) => m.method === 'notifications/progress'),
    'list_openscad_libraries should emit notifications/progress when _meta.progressToken is supplied'
  );
  transport.dispose();
});

test('version history restore_iteration checks out all dependencies (text + binary STL + git_head), emits progress, and blocks symlink escapes', async (t) => {
  if (!HAS_WASM) {
    t.skip('Skipping live WASM checkout test because antigravity-plugin/wasm/ is not populated');
    return;
  }
  clearWorkspaceDepsCaches();
  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-i40-checkout-'));
  const storeDir = join(tmpDir, 'iter-store');
  const repoDir = join(tmpDir, 'repo');
  const outsideDir = mkdtempSync(join(tmpdir(), 'openscad-i40-outside-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  mkdirSync(join(repoDir, 'parts'), { recursive: true });
  mkdirSync(join(repoDir, 'common'), { recursive: true });
  mkdirSync(join(repoDir, 'assets'), { recursive: true });
  initTempGitRepo(repoDir);

  const stlV1 = buildBinaryStlCube(8, 0);
  const stlV2 = buildBinaryStlCube(14, 0);
  const dimsV1 = 'base_h = 10;\n';
  const dimsV2 = 'base_h = 24;\n';
  const entryV1 = [
    'include <../common/dims.scad>',
    'union() {',
    '  cube([20, 20, base_h]);',
    '  translate([6, 6, base_h]) import("../assets/peg.stl");',
    '}',
  ].join('\n');
  const entryV2 = [
    'include <../common/dims.scad>',
    'union() {',
    '  cube([28, 20, base_h]);',
    '  translate([6, 6, base_h]) import("../assets/peg.stl");',
    '}',
  ].join('\n');

  const entryPath = join(repoDir, 'parts', 'assembly.scad');
  const dimsPath = join(repoDir, 'common', 'dims.scad');
  const stlPath = join(repoDir, 'assets', 'peg.stl');

  writeFileSync(stlPath, stlV1);
  writeFileSync(dimsPath, dimsV1, 'utf8');
  writeFileSync(entryPath, entryV1, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'v1 baseline with binary STL'], { cwd: repoDir });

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

  const store = new IterationStore({ rootDir: storeDir });
  const transport = new JsonRpcTransport({ output: out });
  const ctx = createServerContext({
    iterationStore: store,
    logger: new ServerLogger({ stderrMinLevel: null }),
  });
  const router = createMcpServerHandler({ transport, serverContext: ctx });
  const send = async (req: JsonRpcRequest) => router.handleRequest(req);

  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });

  // Record v1 (dimsV1 + stlV1 + entryV1)
  await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: { filePath: entryPath, changeDescription: 'Initial v1' } },
  });
  const r1 = messages.find((m) => m.id === 2)?.result as {
    isError: boolean;
    structuredContent: { modelKey: string; projectId: string; iterationId: string };
  };
  assert.equal(r1.isError, false);

  // Edit ALL 3 files (entry, parent-relative dims.scad, and binary peg.stl) and record v2
  writeFileSync(stlPath, stlV2);
  writeFileSync(dimsPath, dimsV2, 'utf8');
  writeFileSync(entryPath, entryV2, 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'preview_openscad', arguments: { filePath: entryPath, changeDescription: 'Updated v2' } },
  });
  const r2 = messages.find((m) => m.id === 3)?.result as {
    isError: boolean;
    structuredContent: {
      modelKey: string;
      projectId: string;
      depsSha256: string;
      bounds?: { size: number[] };
    };
  };
  assert.equal(r2.isError, false);
  assert.equal(Math.round(r2.structuredContent.bounds?.size[2] ?? 0), 38); // 24 + 14

  // 1. Checkout stored iteration v1 with progressToken -> restores ALL 3 files including binary STL!
  await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'restore_iteration',
        modelKey: r2.structuredContent.modelKey,
        projectId: r2.structuredContent.projectId,
        iterationId: r1.structuredContent.iterationId,
        expectedCurrentDepsSha256: r2.structuredContent.depsSha256,
      },
      _meta: { progressToken: 'tok-checkout-v1' },
    },
  });
  const checkoutV1 = messages.find((m) => m.id === 4)?.result as {
    isError: boolean;
    structuredContent: { restored: boolean; restoredFiles: string[]; restoredFileCount: number };
  };
  assert.equal(checkoutV1.isError, false);
  assert.equal(checkoutV1.structuredContent.restored, true);
  assert.deepEqual(checkoutV1.structuredContent.restoredFiles, [
    'assets/peg.stl',
    'common/dims.scad',
    'parts/assembly.scad',
  ]);
  assert.equal(checkoutV1.structuredContent.restoredFileCount, 3);
  assert.equal(readFileSync(entryPath, 'utf8'), entryV1);
  assert.equal(readFileSync(dimsPath, 'utf8'), dimsV1);
  assert.ok(readFileSync(stlPath).equals(stlV1), 'binary STL dependency must be restored byte-for-byte');
  const checkoutProgress = messages.filter(
    (m) =>
      m.method === 'notifications/progress' &&
      (m.params as { progressToken?: string })?.progressToken === 'tok-checkout-v1'
  );
  assert.ok(checkoutProgress.length >= 3, 'must emit progress notification for each checked-out file');

  // Re-preview after checkout confirms exact v1 geometry (10 + 8 = 18 mm)
  const postCheckoutPreview = await evaluateScad({ filePath: entryPath, serverContext: ctx });
  assert.equal(postCheckoutPreview.isError, false);
  assert.equal(
    Math.round((postCheckoutPreview.structuredContent as { bounds?: { size: number[] } }).bounds?.size[2] ?? 0),
    18
  );

  // 2. Edit dependencies again and checkout git_head -> restores all Git HEAD deps + binary STL!
  writeFileSync(stlPath, stlV2);
  writeFileSync(dimsPath, dimsV2, 'utf8');
  writeFileSync(entryPath, entryV2, 'utf8');
  await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'restore_iteration',
        modelKey: r2.structuredContent.modelKey,
        projectId: r2.structuredContent.projectId,
        iterationId: 'git_head',
        force: true,
      },
    },
  });
  const checkoutHead = messages.find((m) => m.id === 5)?.result as {
    isError: boolean;
    structuredContent: { restored: boolean; restoredFiles: string[] };
  };
  assert.equal(checkoutHead.isError, false);
  assert.equal(checkoutHead.structuredContent.restored, true);
  assert.deepEqual(checkoutHead.structuredContent.restoredFiles, [
    'assets/peg.stl',
    'common/dims.scad',
    'parts/assembly.scad',
  ]);
  assert.equal(readFileSync(dimsPath, 'utf8'), dimsV1);
  assert.ok(readFileSync(stlPath).equals(stlV1));

  // 3. Symlink escape defense: replacing common/dims.scad with symlink outside repo must be rejected
  const secretFile = join(outsideDir, 'secret.scad');
  writeFileSync(secretFile, 'DO_NOT_OVERWRITE = true;\n', 'utf8');
  unlinkSync(dimsPath);
  symlinkSync(secretFile, dimsPath);

  await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'restore_iteration',
        modelKey: r2.structuredContent.modelKey,
        projectId: r2.structuredContent.projectId,
        iterationId: r1.structuredContent.iterationId,
        force: true,
      },
    },
  });
  const escapeRes = messages.find((m) => m.id === 6)?.result as { isError: boolean };
  assert.equal(escapeRes.isError, true, 'symlink escape outside workspaceRoot must be rejected');
  assert.equal(
    readFileSync(secretFile, 'utf8'),
    'DO_NOT_OVERWRITE = true;\n',
    'outside symlink target must never be overwritten during checkout'
  );

  transport.dispose();
});

test('lazy revision checkout: checks out ONLY revisions being diffed (never all revisions) and caches already-checked-out revisions', async (t) => {
  if (!HAS_WASM) {
    t.skip('OpenSCAD WASM binary not present');
    return;
  }

  clearWorkspaceDepsCaches();
  clearGitRefBundleCache();

  const tempRoot = mkdtempSync(join(tmpdir(), 'openscad-lazy-checkout-'));
  t.after(() => {
    clearWorkspaceDepsCaches();
    clearGitRefBundleCache();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const repoDir = join(tempRoot, 'repo');
  const dataDir = join(tempRoot, 'plugin-data');
  mkdirSync(join(repoDir, 'parts'), { recursive: true });
  mkdirSync(join(repoDir, 'common'), { recursive: true });
  mkdirSync(join(repoDir, 'assets'), { recursive: true });

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);

  const entryPath = join(repoDir, 'parts', 'assembly.scad');
  const dimsPath = join(repoDir, 'common', 'dims.scad');
  const stlPath = join(repoDir, 'assets', 'peg.stl');

  // Commit 1 (HEAD~2)
  writeFileSync(dimsPath, 'h = 10;\n', 'utf8');
  writeFileSync(stlPath, buildBinaryStlCube(4, 10));
  writeFileSync(entryPath, 'include <../common/dims.scad>\ncube([10, 10, h]);\nimport("../assets/peg.stl");\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'Rev 1']);

  // Commit 2 (HEAD~1)
  writeFileSync(dimsPath, 'h = 16;\n', 'utf8');
  writeFileSync(stlPath, buildBinaryStlCube(5, 16));
  git(['add', '.']);
  git(['commit', '-m', 'Rev 2']);

  // Commit 3 (HEAD)
  writeFileSync(dimsPath, 'h = 22;\n', 'utf8');
  writeFileSync(stlPath, buildBinaryStlCube(6, 22));
  git(['add', '.']);
  git(['commit', '-m', 'Rev 3']);

  // 1. Listing/previewing Git HEAD timeline summary must NOT eagerly check out transitive dependencies
  const headSummary = await resolveGitHeadSummaryAsync(entryPath, 'assembly.scad', '3d', 'HEAD');
  assert.ok(headSummary);
  assert.equal(headSummary.summary.id, 'git_head');
  assert.equal(
    getGitRefBundleCacheStats().bundleEntries,
    0,
    'resolveGitHeadSummaryAsync must stay lazy and not eagerly check out transitive dependency bundles'
  );
  assert.equal(getGitRefBundleCacheStats().misses, 0);

  // 2. Checking out HEAD for diff checks out ONLY HEAD (never HEAD~1 or HEAD~2) and caches it
  const headFirst = await loadGitRefBundleAsync(entryPath, 'HEAD');
  assert.equal(headFirst.ok, true);
  if (headFirst.ok) {
    assert.equal(headFirst.cacheHit, false, 'first HEAD checkout must be a cache miss');
    assert.ok(headFirst.commitSha && /^[0-9a-f]{40}$/.test(headFirst.commitSha));
    assert.equal(headFirst.files.length, 3, 'HEAD bundle must include entry + dims.scad + binary peg.stl');
  }
  assert.equal(getGitRefBundleCacheStats().bundleEntries, 1);
  assert.equal(getGitRefBundleCacheStats().misses, 1);
  assert.equal(getGitRefBundleCacheStats().hits, 0);

  // Second checkout of HEAD hits cache (0 new checkouts)
  const headSecond = await loadGitRefBundleAsync(entryPath, 'HEAD');
  assert.equal(headSecond.ok, true);
  if (headSecond.ok) {
    assert.equal(headSecond.cacheHit, true, 'already checked-out HEAD revision must be served from cache');
    assert.equal(headSecond.files.length, 3);
  }
  assert.equal(getGitRefBundleCacheStats().bundleEntries, 1);
  assert.equal(getGitRefBundleCacheStats().misses, 1);
  assert.equal(getGitRefBundleCacheStats().hits, 1);

  // Checking out HEAD~1 adds ONLY HEAD~1 (still never HEAD~2), then hits cache on repeat
  const prevFirst = await loadGitRefBundleAsync(entryPath, 'HEAD~1');
  assert.equal(prevFirst.ok, true);
  if (prevFirst.ok) {
    assert.equal(prevFirst.cacheHit, false);
    assert.ok(prevFirst.files.some((f) => f.path === 'common/dims.scad' && f.content.includes('h = 16')));
  }
  assert.equal(getGitRefBundleCacheStats().bundleEntries, 2, 'only HEAD and HEAD~1 should be cached (never HEAD~2)');
  const prevSecond = await loadGitRefBundleAsync(entryPath, 'HEAD~1');
  assert.equal(prevSecond.ok, true);
  if (prevSecond.ok) {
    assert.equal(prevSecond.cacheHit, true);
  }
  assert.equal(getGitRefBundleCacheStats().hits, 2);
  assert.equal(getGitRefBundleCacheStats().misses, 2);

  // 3. Stored iteration selective checkout & caching: diffing v1 vs v3 must NOT re-render untouched v2
  const out = new PassThrough();
  const messages: Array<Record<string, unknown>> = [];
  let outBuf = '';
  out.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    let nl: number;
    while ((nl = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const store = new IterationStore({ rootDir: dataDir });
  const transport = new JsonRpcTransport({ output: out });
  const sctx = createServerContext({
    iterationStore: store,
    logger: new ServerLogger({ stderrMinLevel: null }),
  });
  const router = createMcpServerHandler({ transport, serverContext: sctx });
  const send = async (req: JsonRpcRequest) => router.handleRequest(req);

  await send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });

  // Record 3 local iterations (v1, v2, v3)
  writeFileSync(dimsPath, 'h = 12;\n', 'utf8');
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'preview_openscad', arguments: { filePath: entryPath } } });
  const r1 = messages.find((m) => m.id === 2)?.result as { structuredContent: { modelKey: string; projectId: string; iterationId: string } };

  writeFileSync(dimsPath, 'h = 18;\n', 'utf8');
  await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'preview_openscad', arguments: { filePath: entryPath } } });
  const r2 = messages.find((m) => m.id === 3)?.result as { structuredContent: { iterationId: string } };

  writeFileSync(dimsPath, 'h = 28;\n', 'utf8');
  await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'preview_openscad', arguments: { filePath: entryPath } } });
  const r3 = messages.find((m) => m.id === 4)?.result as { structuredContent: { iterationId: string } };

  const modelKey = r1.structuredContent.modelKey;
  const projectId = r1.structuredContent.projectId;

  // Simulate evicted mesh cache for all 3 stored iterations by removing their cache/*.off.gz files
  const wsHistStore = new IterationStore({
    rootDir: join(repoDir, '.openscad_history'),
    compressBundles: false,
    meshSubdir: 'cache',
  });
  for (const iterId of [r1.structuredContent.iterationId, r2.structuredContent.iterationId, r3.structuredContent.iterationId]) {
    const meshGzPath = join(repoDir, '.openscad_history', modelKey, 'cache', `${iterId}.off.gz`);
    assert.equal(existsSync(meshGzPath), true, `expected persisted mesh ${meshGzPath}`);
    unlinkSync(meshGzPath);
  }
  assert.equal(wsHistStore.getIteration(modelKey, r1.structuredContent.iterationId)?.needsRerender, true);
  assert.equal(wsHistStore.getIteration(modelKey, r2.structuredContent.iterationId)?.needsRerender, true);
  assert.equal(wsHistStore.getIteration(modelKey, r3.structuredContent.iterationId)?.needsRerender, true);

  // Diff v1 -> v3: must check out & re-cache ONLY v1 and v3, leaving v2 untouched!
  await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'diff_iterations',
        modelKey,
        projectId,
        fromIterationId: r1.structuredContent.iterationId,
        toIterationId: r3.structuredContent.iterationId,
      },
    },
  });
  const diff1 = messages.find((m) => m.id === 5)?.result as { isError: boolean; structuredContent: { ok: boolean } };
  assert.equal(diff1.isError, false);
  assert.equal(diff1.structuredContent.ok, true);

  assert.equal(
    wsHistStore.getIteration(modelKey, r1.structuredContent.iterationId)?.needsRerender,
    false,
    'diffed operand v1 must be re-cached after checkout'
  );
  assert.equal(
    wsHistStore.getIteration(modelKey, r3.structuredContent.iterationId)?.needsRerender,
    false,
    'diffed operand v3 must be re-cached after checkout'
  );
  assert.equal(
    wsHistStore.getIteration(modelKey, r2.structuredContent.iterationId)?.needsRerender,
    true,
    'non-diffed revision v2 must NOT be checked out or re-rendered'
  );

  // Second diff v1 -> v3 must hit cache for both operands & CSG diff
  await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'render_scad',
      arguments: {
        action: 'diff_iterations',
        modelKey,
        projectId,
        fromIterationId: r1.structuredContent.iterationId,
        toIterationId: r3.structuredContent.iterationId,
      },
    },
  });
  const diff2 = messages.find((m) => m.id === 6)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; cacheHit: boolean; headCacheHit: boolean };
  };
  assert.equal(diff2.isError, false);
  assert.equal(diff2.structuredContent.headCacheHit, true, 'cached v1 operand must report headCacheHit: true');
  assert.equal(diff2.structuredContent.cacheHit, true, 'repeat diff of cached revisions must report cacheHit: true');

  transport.dispose();
});

test('viewer revision checkout, diff, and restore flows stay non-blocking and cache checked-out revisions client-side', () => {
  const viewerSrc = [
    readFileSync(resolve(REPO_ROOT, 'src/mcp-app/viewer/viewerTimelineActions.ts'), 'utf8'),
    readFileSync(resolve(REPO_ROOT, 'src/mcp-app/viewer/viewerDiff.ts'), 'utf8'),
  ].join('\n');

  const extractFn = (name: string): string => {
    const m = viewerSrc.match(new RegExp(`(?:export\\s+)?async function ${name}\\b[\\s\\S]{0,7000}?\\n\\}`));
    assert.ok(m, `src/mcp-app/viewer/{viewerTimelineActions,viewerDiff}.ts must define ${name}`);
    return m[0];
  };

  for (const fnName of [
    'loadIterationById',
    'loadIterationDiff',
    'handleRestoreSelectedIteration',
    'requestServerDiff',
  ]) {
    const body = extractFn(fnName);
    assert.ok(
      !body.includes('setSpinner(true'),
      `${fnName} must never block the 3D/2D viewport with setSpinner(true)`
    );
    assert.match(
      body,
      /setCheckoutProgressBanner\(\s*true/,
      `${fnName} must show non-blocking checkout status to the user`
    );
  }

  const loadSingleBody = extractFn('loadIterationById');
  assert.ok(loadSingleBody.includes('getCachedViewerIterationPayload('), 'loadIterationById must reuse cached checked-out revisions');
  assert.ok(loadSingleBody.includes('cacheViewerIterationPayload('), 'loadIterationById must cache checked-out revisions');

  const loadDiffBody = extractFn('loadIterationDiff');
  assert.ok(loadDiffBody.includes('getCachedViewerDiffPayload('), 'loadIterationDiff must reuse cached diff results');
  assert.ok(loadDiffBody.includes('cacheViewerDiffPayload('), 'loadIterationDiff must cache diff results');
  assert.ok(loadDiffBody.includes('cacheViewerMesh('), 'loadIterationDiff must cache checked-out diff operand meshes');

  const restoreBody = extractFn('handleRestoreSelectedIteration');
  assert.ok(
    restoreBody.includes("requestServerRender(true, 'manual', restoreDesc, true)"),
    'post-checkout re-render must stay non-blocking'
  );
});

test.after(async () => {
  await disposeWasmPool();
  if (PREV_PLUGIN_ROOT === undefined) delete process.env.PLUGIN_ROOT;
  else process.env.PLUGIN_ROOT = PREV_PLUGIN_ROOT;
});
