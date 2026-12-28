// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');

async function sendMcpRequests(
  serverPath: string,
  requests: Array<Record<string, unknown>>,
  timeoutMs = 15000,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<Array<Record<string, unknown>>> {
  const child = spawn('node', [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR, ...extraEnv },
  });
  const responses: Array<Record<string, unknown>> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  return await new Promise<Array<Record<string, unknown>>>((resolveDone, rejectDone) => {
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      if (responses.length >= requests.length) {
        resolveDone(responses);
      }
    });
    child.on('error', rejectDone);

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    timer = setTimeout(
      () =>
        rejectDone(
          new Error(
            `Timed out waiting for ${requests.length} MCP responses (got ${responses.length})`
          )
        ),
      timeoutMs
    );
  }).finally(() => {
    if (timer) clearTimeout(timer);
    child.kill();
  });
}

test('antigravity-plugin manifest, mcp_config, logo, rules, and skill conform to Antigravity v1 spec', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const allowedManifestKeys = new Set([
    '$schema',
    'name',
    'displayName',
    'description',
    'version',
    'disabled',
    'logo',
    'suggestedPrompts',
    'skills',
    'author',
    'homepage',
    'repository',
    'license',
    'keywords',
    'extensions',
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedManifestKeys.has(key), `plugin.json contains unsupported v1 schema key: ${key}`);
  }
  assert.match(String(manifest.name), /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName && manifest.description && manifest.version);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.ok(existsSync(join(PLUGIN_DIR, String(manifest.logo))));

  const mcpCfg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  const serverCfg = mcpCfg.mcpServers.openscad;
  assert.equal(serverCfg.command, 'node');
  assert.ok(
    serverCfg.args.some((a: string) => a.includes('${PLUGIN_ROOT}/scripts/mcp-server.mjs'))
  );
  assert.equal(serverCfg.timeoutSeconds, 60);
  assert.equal(
    serverCfg.env?.PLUGIN_DATA,
    undefined,
    'mcp_config.json must not declare PLUGIN_DATA in env (Antigravity sets it automatically and --strict warns)'
  );
  const configuredTools = (serverCfg.tools ?? {}) as Record<string, { eager?: boolean }>;
  for (const [toolName, toolCfg] of Object.entries(configuredTools)) {
    assert.notEqual(
      toolCfg?.eager,
      true,
      `mcp_config.json must keep ${toolName} non-eager by design`
    );
  }
  assert.equal(serverCfg.variables, undefined, 'mcp_config.json must not declare required variables');

  const skillPath = join(PLUGIN_DIR, 'skills/openscad-preview/SKILL.md');
  assert.ok(existsSync(skillPath));
  const skillText = readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\s*\nname:\s*openscad-preview\b/);
  assert.match(skillText, /print_plate/);
  assert.match(skillText, /assembled/);
  assert.match(skillText, /exploded/);
  assert.match(skillText, /\/\* \[Hidden\] \*\//);

  const rulePath = join(PLUGIN_DIR, 'rules/openscad-authoring.md');
  assert.ok(existsSync(rulePath), 'rules/openscad-authoring.md must exist');
  const ruleText = readFileSync(rulePath, 'utf8');
  assert.match(
    ruleText,
    /^---\r?\ntrigger:\s*glob\r?\nglobs:\s*"\*\.scad,\s*\*\*\/\*\.scad"\r?\ndescription:\s*"[^"]+"\r?\n---/,
    'openscad-authoring.md must start with valid Antigravity glob rule YAML frontmatter'
  );
  assert.match(ruleText, /DejaVu Sans/);
  assert.match(ruleText, /preview_openscad/);
  assert.match(ruleText, /diff_openscad/);
  assert.match(ruleText, /print_plate/);
  assert.match(ruleText, /assembled/);
  assert.match(ruleText, /exploded/);
  assert.match(ruleText, /\/\* \[Hidden\] \*\//);

  const pluginReadme = readFileSync(join(PLUGIN_DIR, 'README.md'), 'utf8');
  assert.equal(
    /customize,\s*and\s+export\s+`\.scad`/i.test(pluginReadme),
    false,
    'plugin README should not advertise broken iframe export'
  );
});

test('build-plugin builds valid mcp-server.mjs, run-mcp-server.sh, and viewer.html under 10 MiB and passes MCP handshake', async () => {
  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const workerPath = join(PLUGIN_DIR, 'scripts/wasm-worker.mjs');
  const launcherPath = join(PLUGIN_DIR, 'scripts/run-mcp-server.sh');
  const viewerPath = join(PLUGIN_DIR, 'scripts/viewer.html');
  if (
    !existsSync(serverPath) ||
    !existsSync(workerPath) ||
    !existsSync(launcherPath) ||
    !existsSync(viewerPath)
  ) {
    execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });
  }

  assert.ok(existsSync(serverPath));
  assert.ok(existsSync(workerPath));
  assert.ok(existsSync(launcherPath));
  assert.ok(existsSync(viewerPath));
  execFileSync('node', ['--check', serverPath]);
  execFileSync('node', ['--check', workerPath]);
  execFileSync('/bin/sh', ['-n', launcherPath]);

  const htmlText = readFileSync(viewerPath, 'utf8');
  const htmlBytes = Buffer.byteLength(htmlText, 'utf8');
  assert.ok(htmlBytes > 1000 && htmlBytes < 10 * 1024 * 1024, `viewer.html size=${htmlBytes}`);
  assert.ok(htmlText.includes('id="btn-cancel-render"'));
  assert.ok(htmlText.includes('id="btn-display"'));
  assert.ok(htmlText.includes('id="display-popover"'));
  assert.ok(htmlText.includes('id="display-xray-dot"'));
  assert.ok(htmlText.includes('id="btn-xray"'));
  assert.ok(htmlText.includes('uViewDir'));
  assert.ok(htmlText.includes('uXRayMode'));
  assert.ok(htmlText.includes('uColorOverride'));
  assert.ok(htmlText.includes('id="btn-pin"'));
  assert.ok(htmlText.includes('id="btn-send-agent"'));
  assert.ok(htmlText.includes('id="btn-send-new-thread"'));
  assert.ok(htmlText.includes('id="pin-leader-svg"'));
  assert.ok(htmlText.includes('id="pin-overlay"'));
  assert.ok(htmlText.includes('id="pin-popover"'));
  assert.ok(htmlText.includes('id="pin-popover-telemetry"'));
  assert.ok(htmlText.includes('id="btn-pin-coords-toggle"'));
  assert.ok(htmlText.includes('id="pin-quick-chips"'));
  assert.ok(htmlText.includes('id="btn-pin-send"'));
  assert.ok(htmlText.includes('id="hud-pins"'));
  assert.ok(htmlText.includes('id="view-menu-wrap"'));
  assert.ok(htmlText.includes('id="btn-view"'));
  assert.ok(htmlText.includes('id="view-popover"'));
  assert.ok(htmlText.includes('id="btn-view-ortho"'));
  assert.ok(htmlText.includes('id="btn-view-shortcuts"'));
  assert.ok(htmlText.includes('id="hud-top-left-stack"'));
  assert.ok(htmlText.includes('id="viewcube-widget"'));
  assert.ok(htmlText.includes('id="vc-cube"'));
  assert.ok(htmlText.includes('id="vc-triad-axes"'));
  assert.ok(htmlText.includes('id="vc-home-btn"'));
  assert.ok(htmlText.includes('id="vc-roll-bar"'));
  assert.ok(htmlText.includes('id="vc-caret-btn"'));
  assert.ok(htmlText.includes('id="shortcuts-modal"'));
  assert.ok(htmlText.includes('id="toast-pill"'));
  assert.ok(htmlText.includes('id="canvas3d" tabindex="0"'));
  assert.ok(htmlText.includes('id="measure-overlay"'));
  assert.ok(htmlText.includes('id="measure-reticle-svg"'));
  assert.ok(htmlText.includes('id="measure-hover-pill"'));
  assert.ok(htmlText.includes('id="btn-meas-mode-2pt"'));
  assert.ok(htmlText.includes('id="btn-meas-mode-wall"'));
  assert.ok(htmlText.includes('id="btn-meas-snap"'));
  assert.ok(htmlText.includes('id="btn-meas-unit"'));
  assert.ok(htmlText.includes('id="btn-meas-copy"'));
  assert.ok(htmlText.includes('id="meas-axis-bar"'));
  assert.ok(htmlText.includes('id="meas-circle-spacing"'));
  assert.ok(htmlText.includes('id="measure-kept-overlay"'));
  assert.ok(htmlText.includes('id="btn-meas-mode-angle"'));
  assert.ok(htmlText.includes('id="btn-meas-keep"'));
  assert.ok(htmlText.includes('id="meas-saved-wrap"'));
  assert.ok(htmlText.includes('id="meas-saved-toggle"'));
  assert.ok(htmlText.includes('id="meas-saved-list"'));

  const responses = await sendMcpRequests(serverPath, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
    { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://openscad/viewer.html' } },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'view_scad_file',
        arguments: { file: { name: 'demo.scad', resourceUri: 'antigravity-file://123/demo.scad' } },
      },
    },
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'render_scad', arguments: { deferredMeshId: 'mesh_missing' } },
    },
  ]);

  const initRes = responses.find((r) => r.id === 1)?.result as Record<string, unknown>;
  assert.ok(initRes);
  assert.ok(
    ((initRes.capabilities as Record<string, unknown>).extensions as Record<string, unknown>)[
      'io.modelcontextprotocol/ui'
    ]
  );
  const initMeta = initRes._meta as
    | {
        runtime?: {
          nodeVersion?: string;
          nodeMajor?: number;
          isBundledRuntime?: boolean;
          isSupported?: boolean;
          label?: string;
        };
      }
    | undefined;
  assert.equal(initMeta?.runtime?.nodeVersion, process.versions.node);
  assert.equal(initMeta?.runtime?.nodeMajor, Number.parseInt(process.versions.node.split('.')[0], 10));
  assert.equal(initMeta?.runtime?.isBundledRuntime, false);
  assert.equal(initMeta?.runtime?.isSupported, true);
  assert.equal(initMeta?.runtime?.label, `Node v${process.versions.node} (system)`);
  assert.equal(JSON.stringify(initMeta).includes(process.execPath), false);

  const tools = (
    responses.find((r) => r.id === 2)?.result as { tools: Array<Record<string, unknown>> }
  ).tools;
  const previewTool = tools.find((t) => t.name === 'preview_openscad');
  const diffTool = tools.find((t) => t.name === 'diff_openscad');
  const fileTool = tools.find((t) => t.name === 'view_scad_file');
  const renderTool = tools.find((t) => t.name === 'render_scad');
  assert.ok(previewTool && diffTool && fileTool && renderTool);
  const renderProps = (renderTool.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.ok(renderProps.action && renderProps.requestKey && renderProps.supersedeKey && renderProps.pngBase64);
  assert.ok(renderProps.action.enum?.includes('save_snapshot'));

  const sideEffectingAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  };
  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  assert.deepEqual(previewTool.annotations, sideEffectingAnnotations);
  assert.deepEqual(diffTool.annotations, sideEffectingAnnotations);
  assert.deepEqual(fileTool.annotations, readOnlyAnnotations);
  assert.deepEqual(renderTool.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  });

  const helperPrefix = '[Internal MCP App viewer helper — agents should call preview_openscad]';
  assert.ok(String(fileTool.description).startsWith(helperPrefix));
  assert.ok(String(renderTool.description).startsWith(helperPrefix));

  const previewMeta = previewTool._meta as Record<string, Record<string, unknown>>;
  const previewEntrypoints = previewMeta['com.google.antigravity/ui'].entrypoints as Array<{
    type: string;
    title: string;
  }>;
  assert.equal(previewEntrypoints[0].type, 'aux_pane');
  assert.equal(previewEntrypoints[0].title, 'OpenSCAD Preview');

  const diffMeta = diffTool._meta as Record<string, Record<string, unknown>>;
  const diffEntrypoints = diffMeta['com.google.antigravity/ui'].entrypoints as Array<{
    type: string;
    title: string;
  }>;
  assert.equal(diffEntrypoints[0].type, 'aux_pane');
  assert.equal(diffEntrypoints[0].title, 'OpenSCAD 3D Diff');

  const fileMeta = fileTool._meta as Record<string, Record<string, unknown>>;
  const fileEntrypoints = fileMeta['com.google.antigravity/ui'].entrypoints as Array<{
    type: string;
    extensions: string[];
  }>;
  assert.equal(fileEntrypoints[0].type, 'file');
  assert.deepEqual(fileEntrypoints[0].extensions, ['.scad']);

  const contents = (
    responses.find((r) => r.id === 4)?.result as {
      contents: Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: unknown } } }>;
    }
  ).contents;
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(contents[0].text.includes('<!DOCTYPE html>'));
  assert.ok(contents[0].text.includes('id="export-select" class="select hidden" disabled'));
  assert.ok(contents[0]._meta?.ui?.csp);

  // 6: deferredMeshId cache miss returns clean isError: true
  const rMiss = responses.find((r) => r.id === 6)?.result as {
    isError: boolean;
    structuredContent: { ok: boolean; error: string };
  };
  assert.equal(rMiss.isError, true);
  assert.equal(rMiss.structuredContent.ok, false);
});

test('mcp-server returns friendly empty state when preview_openscad is launched manually with {}', async () => {
  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const responses = await sendMcpRequests(serverPath, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'preview_openscad', arguments: {} },
    },
  ]);

  const emptyRes = responses.find((r) => r.id === 2)?.result as {
    isError: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent: { ok: boolean; empty?: boolean; previewHtmlPath?: string };
  };
  assert.equal(emptyRes.isError, false);
  assert.equal(emptyRes.structuredContent.ok, true);
  assert.equal(emptyRes.structuredContent.empty, true);
  assert.equal(emptyRes.structuredContent.previewHtmlPath, undefined);
  assert.ok(emptyRes.content[0].text.includes('No OpenSCAD file selected'));
});

test('mcp-server live WASM tools/call renders 3D with -D overrides, multi-file include, text() with Fontconfig, 2D SVG fallback, STL export, and errors', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live WASM MCP test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const tmpProj = mkdtempSync(join(tmpdir(), 'scad-mcp-proj-'));
  try {
    writeFileSync(join(tmpProj, 'dims.scad'), 'box_h = 15;\n');
    const mainPath = join(tmpProj, 'main.scad');
    writeFileSync(mainPath, 'include <dims.scad>\ncube([20, 12, box_h]);\n');

    const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
    const responses = await sendMcpRequests(serverPath, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: 'width = 20; // [10:5:100]\ncolor("blue") cube([width, 10, 5]);',
            displayName: 'box.scad',
            overrides: { width: 40 },
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            filePath: mainPath,
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: 'circle(r = 12);',
            displayName: 'disc.scad',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'render_scad',
          arguments: {
            code: 'cube([5, 5, 5]);',
            exportFormat: 'stl',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: 'cube([10, 10, 10]',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: 'linear_extrude(5) text("HI", size = 10);',
            displayName: 'text.scad',
          },
        },
      },
    ]);

    const r3d = responses.find((r) => r.id === 10)?.result as {
      isError: boolean;
      structuredContent: {
        ok: boolean;
        mode: string;
        format: string;
        bounds: { size: [number, number, number] };
        triangleCount: number;
        dataText: string;
      };
    };
    assert.equal(r3d.isError, false);
    assert.deepEqual(r3d.structuredContent.bounds.size, [40, 10, 5]);
    assert.equal(r3d.structuredContent.triangleCount, 12);

    const rMulti = responses.find((r) => r.id === 11)?.result as {
      isError: boolean;
      structuredContent: {
        ok: boolean;
        projectId: string;
        bounds: { size: [number, number, number] };
      };
    };
    assert.equal(rMulti.isError, false);
    assert.ok(rMulti.structuredContent.projectId.startsWith('proj_'));
    assert.deepEqual(rMulti.structuredContent.bounds.size, [20, 12, 15]);

    const r2d = responses.find((r) => r.id === 12)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; mode: string; format: string; dataText: string };
    };
    assert.equal(r2d.isError, false);
    assert.equal(r2d.structuredContent.mode, '2d');
    assert.equal(r2d.structuredContent.format, 'svg');
    assert.ok(r2d.structuredContent.dataText.includes('<svg'));

    const rStl = responses.find((r) => r.id === 13)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; format: string; dataBase64: string };
    };
    assert.equal(rStl.isError, false);
    assert.equal(rStl.structuredContent.format, 'stl');
    assert.ok(rStl.structuredContent.dataBase64.length > 100);

    const rErr = responses.find((r) => r.id === 14)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; error: string };
    };
    assert.equal(rErr.isError, true);
    assert.equal(rErr.structuredContent.ok, false);

    const rText = responses.find((r) => r.id === 15)?.result as {
      isError: boolean;
      structuredContent: {
        ok: boolean;
        bounds: { size: [number, number, number] };
        triangleCount: number;
      };
    };
    assert.equal(rText.isError, false);
    assert.equal(rText.structuredContent.ok, true);
    assert.ok(rText.structuredContent.triangleCount > 20, 'text() should produce 3D glyph geometry');
    assert.ok(Math.abs(rText.structuredContent.bounds.size[2] - 5) < 0.01);
  } finally {
    rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('mcp-server writes standalone HTML preview in non-UI CLI clients and respects UI capability', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live WASM CLI HTML fallback test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const previewTmpBase = join(tmpdir(), 'openscad-preview');
  mkdirSync(previewTmpBase, { recursive: true });
  const tmpOut = realpathSync(mkdtempSync(join(previewTmpBase, 'scad-html-fallback-')));
  let autoHtmlPath: string | undefined;

  try {
    // 1. Non-UI client (no io.modelcontextprotocol/ui extension) -> auto-writes HTML preview
    const cliResponses = await sendMcpRequests(serverPath, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: '// </script> test\ncube([8, 9, 10]);',
            displayName: 'cli_cube.scad',
          },
        },
      },
    ]);

    const cliRes = cliResponses.find((r) => r.id === 2)?.result as {
      isError: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: { ok: boolean; previewHtmlPath?: string };
    };
    assert.equal(cliRes.isError, false);
    assert.ok(cliRes.structuredContent.previewHtmlPath, 'non-UI client should receive previewHtmlPath');
    autoHtmlPath = cliRes.structuredContent.previewHtmlPath;
    assert.ok(existsSync(autoHtmlPath), 'auto-generated HTML preview file should exist');
    assert.ok(cliRes.content[0].text.includes(autoHtmlPath));

    const htmlContent = readFileSync(autoHtmlPath, 'utf8');
    assert.ok(htmlContent.includes('window.__OPENSCAD_PRELOADED_PAYLOAD__'));
    assert.ok(!htmlContent.includes('// </script> test'), 'script-breaking tags in sourceCode must be escaped');

    // 2. UI client (advertises io.modelcontextprotocol/ui) -> skips auto-write unless outputHtmlPath is provided
    const explicitPath = join(tmpOut, 'explicit.html');
    const uiResponses = await sendMcpRequests(serverPath, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
        },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: { code: 'cube([4, 4, 4]);', displayName: 'ui_cube.scad' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'preview_openscad',
          arguments: {
            code: 'cube([4, 4, 4]);',
            displayName: 'ui_cube.scad',
            outputHtmlPath: explicitPath,
          },
        },
      },
    ]);

    const uiAuto = uiResponses.find((r) => r.id === 2)?.result as {
      structuredContent: { previewHtmlPath?: string };
    };
    assert.equal(uiAuto.structuredContent.previewHtmlPath, undefined);

    const uiExplicit = uiResponses.find((r) => r.id === 3)?.result as {
      structuredContent: { previewHtmlPath?: string };
    };
    assert.equal(uiExplicit.structuredContent.previewHtmlPath, explicitPath);
    assert.ok(existsSync(explicitPath));
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
    if (autoHtmlPath && existsSync(autoHtmlPath)) {
      rmSync(autoHtmlPath, { force: true });
    }
  }
});

test('mcp-server writeStandalonePreviewHtml blocks traversal, symlinks, non-HTML extensions, and clobbering non-preview files', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live WASM outputHtmlPath hardening test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-html-sec-data-'));
  const tmpOutside = realpathSync(mkdtempSync(join(tmpdir(), 'openscad-html-sec-outside-')));
  const tmpWorkspace = realpathSync(mkdtempSync(join(tmpdir(), 'openscad-html-sec-ws-')));
  const scadPath = join(tmpWorkspace, 'part.scad');
  writeFileSync(scadPath, 'cube([6, 6, 6]);\n', 'utf8');

  const outsideHtml = join(tmpOutside, 'escape.html');
  const workspaceSubdir = join(tmpWorkspace, 'previews');
  const allowedWsHtml = join(workspaceSubdir, 'part.preview.html');
  const nonHtmlPath = join(tmpWorkspace, 'not_html.js');
  const userHtmlPath = join(tmpWorkspace, 'user_page.html');
  writeFileSync(userHtmlPath, '<!doctype html><html><body><h1>Important User Page</h1></body></html>', 'utf8');

  const realTargetDir = join(tmpWorkspace, 'real_dir');
  mkdirSync(realTargetDir, { recursive: true });
  const symlinkDir = join(tmpWorkspace, 'link_dir');
  symlinkSync(realTargetDir, symlinkDir);
  const symlinkDirHtml = join(symlinkDir, 'through_dir_link.html');

  const symlinkFileTarget = join(tmpWorkspace, 'real_preview.html');
  writeFileSync(symlinkFileTarget, '<!-- OpenSCAD 3D Preview -->', 'utf8');
  const symlinkFile = join(tmpWorkspace, 'link_file.html');
  symlinkSync(symlinkFileTarget, symlinkFile);

  const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
  try {
    await session.call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
    });

    // 1. Inline code writing outside tmpdir()/openscad-preview is rejected
    const rOutsideInline = await session.callTool('preview_openscad', {
      code: 'cube(5);',
      outputHtmlPath: outsideHtml,
    });
    assert.equal(rOutsideInline.structuredContent.previewHtmlPath, undefined);
    assert.equal(existsSync(outsideHtml), false);
    assert.match(rOutsideInline.content[0].text, /outside the temporary preview directory/i);

    // 2. Workspace file writing outside active workspace root via traversal is rejected
    const rTraversal = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: join(tmpWorkspace, '..', 'escape.html'),
    });
    assert.equal(rTraversal.structuredContent.previewHtmlPath, undefined);
    assert.match(rTraversal.content[0].text, /outside the active workspace/i);

    // 3. Non-.html/.htm extension inside workspace is rejected
    const rBadExt = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: nonHtmlPath,
    });
    assert.equal(rBadExt.structuredContent.previewHtmlPath, undefined);
    assert.equal(existsSync(nonHtmlPath), false);
    assert.match(rBadExt.content[0].text, /\.html or \.htm extension/i);

    // 4. Symlinked parent directory inside workspace is rejected
    const rSymlinkDir = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: symlinkDirHtml,
    });
    assert.equal(rSymlinkDir.structuredContent.previewHtmlPath, undefined);
    assert.equal(existsSync(join(realTargetDir, 'through_dir_link.html')), false);
    assert.match(rSymlinkDir.content[0].text, /symlink/i);

    // 5. Symlinked target file inside workspace is rejected
    const rSymlinkFile = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: symlinkFile,
    });
    assert.equal(rSymlinkFile.structuredContent.previewHtmlPath, undefined);
    assert.equal(readFileSync(symlinkFileTarget, 'utf8'), '<!-- OpenSCAD 3D Preview -->');
    assert.match(rSymlinkFile.content[0].text, /symlink/i);

    // 6. Existing .html file without OpenSCAD preview marker is NOT clobbered
    const rNoClobber = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: userHtmlPath,
    });
    assert.equal(rNoClobber.structuredContent.previewHtmlPath, undefined);
    assert.equal(
      readFileSync(userHtmlPath, 'utf8'),
      '<!doctype html><html><body><h1>Important User Page</h1></body></html>'
    );
    assert.match(rNoClobber.content[0].text, /without OpenSCAD preview marker/i);

    // 7. Valid new .html inside active workspace succeeds, and re-writing over it also succeeds
    const rAllowed = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: allowedWsHtml,
    });
    assert.equal(rAllowed.structuredContent.previewHtmlPath, allowedWsHtml);
    assert.ok(existsSync(allowedWsHtml));
    assert.ok(readFileSync(allowedWsHtml, 'utf8').includes('__OPENSCAD_PRELOADED_PAYLOAD__'));

    const rOverwritePreview = await session.callTool('preview_openscad', {
      filePath: scadPath,
      outputHtmlPath: allowedWsHtml,
    });
    assert.equal(rOverwritePreview.structuredContent.previewHtmlPath, allowedWsHtml);
  } finally {
    await session.close();
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpOutside, { recursive: true, force: true });
    rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});

test('mcp-server diff_openscad renders visual 3D diff for inline snippets, Git HEAD repo, and handles untracked files', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live WASM diff_openscad test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpRepo = mkdtempSync(join(tmpdir(), 'scad-git-diff-'));
  try {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    const trackedPath = join(tmpRepo, 'part.scad');
    writeFileSync(trackedPath, 'cube([10, 10, 10]);\n');
    execFileSync('git', ['add', 'part.scad'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });

    // Modify working tree version
    writeFileSync(trackedPath, 'cube([20, 10, 15]);\n');
    const untrackedPath = join(tmpRepo, 'untracked.scad');
    writeFileSync(untrackedPath, 'cube([5, 5, 5]);\n');

    const responses = await sendMcpRequests(serverPath, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
        },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'diff_openscad',
          arguments: { filePath: trackedPath },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'diff_openscad',
          arguments: {
            beforeCode: 'cube([10, 10, 10]);',
            afterCode: 'cube([14, 10, 12]);',
            displayName: 'snippet.scad',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'diff_openscad',
          arguments: { filePath: untrackedPath },
        },
      },
    ]);

    const gitDiff = responses.find((r) => r.id === 2)?.result as {
      isError: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: {
        ok: boolean;
        isDiff: boolean;
        headRef: string;
        dataText: string;
        headDataText: string;
        diffStats: { deltaSize: [number, number, number] };
      };
    };
    assert.equal(gitDiff.isError, false, gitDiff.content[0]?.text);
    assert.equal(gitDiff.structuredContent.ok, true);
    assert.equal(gitDiff.structuredContent.isDiff, true);
    assert.equal(gitDiff.structuredContent.headRef, 'HEAD');
    assert.ok(gitDiff.structuredContent.dataText.includes('OFF'));
    assert.ok(gitDiff.structuredContent.headDataText.includes('OFF'));
    assert.deepEqual(gitDiff.structuredContent.diffStats.deltaSize, [10, 0, 5]);

    const inlineDiff = responses.find((r) => r.id === 3)?.result as {
      isError: boolean;
      structuredContent: {
        ok: boolean;
        isDiff: boolean;
        diffStats: { deltaSize: [number, number, number] };
      };
    };
    assert.equal(inlineDiff.isError, false);
    assert.equal(inlineDiff.structuredContent.isDiff, true);
    assert.deepEqual(inlineDiff.structuredContent.diffStats.deltaSize, [4, 0, 2]);

    const untrackedDiff = responses.find((r) => r.id === 4)?.result as {
      isError: boolean;
      content: Array<{ type: string; text: string }>;
    };
    assert.equal(untrackedDiff.isError, true);
    assert.ok(untrackedDiff.content[0].text.toLowerCase().includes('untracked'));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('mcp-server worker engine stays non-blocking on ping, handles cancel, supersedeKey, notifications/cancelled, timeout recovery, SHA-256 cache hits, and clean close teardown', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live worker MCP test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const heavyCode = 'minkowski() { sphere(r=10, $fn=44); sphere(r=3, $fn=24); }';

  const child = spawn('node', [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PLUGIN_ROOT: PLUGIN_DIR,
      OPENSCAD_RENDER_TIMEOUT_MS: '250',
    },
  });

  const pendingWaiters = new Map<number, (msg: Record<string, unknown>) => void>();
  const received = new Map<number, Record<string, unknown>>();
  let buffer = '';

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const id = parsed.id as number | undefined;
      if (id !== undefined) {
        const waiter = pendingWaiters.get(id);
        if (waiter) {
          pendingWaiters.delete(id);
          waiter(parsed);
        } else {
          received.set(id, parsed);
        }
      }
    }
  });

  const send = (msg: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  const waitForId = (id: number, timeoutMs = 15_000): Promise<Record<string, unknown>> => {
    const existing = received.get(id);
    if (existing) {
      received.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise((resolveDone, rejectDone) => {
      const timer = setTimeout(() => {
        pendingWaiters.delete(id);
        rejectDone(new Error(`Timed out waiting for JSON-RPC response id=${id}`));
      }, timeoutMs);
      pendingWaiters.set(id, (msg) => {
        clearTimeout(timer);
        resolveDone(msg);
      });
    });
  };

  try {
    // Initialize as UI host so preview_openscad skips HTML file writes
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      },
    });
    await waitForId(1);

    // Warm worker & verify cache miss -> <10 ms cache hit
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'preview_openscad',
        arguments: { code: 'cube([6, 7, 8]);', displayName: 'cached.scad', timeoutMs: 10_000 },
      },
    });
    const rFirst = (await waitForId(2)).result as {
      isError: boolean;
      structuredContent: { ok: boolean; cacheHit: boolean; depsSha256: string };
    };
    assert.equal(rFirst.isError, false);
    assert.equal(rFirst.structuredContent.ok, true);
    assert.equal(rFirst.structuredContent.cacheHit, false);
    assert.match(rFirst.structuredContent.depsSha256, /^[0-9a-f]{64}$/);

    const tCache = performance.now();
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'preview_openscad',
        arguments: { code: 'cube([6, 7, 8]);', displayName: 'cached.scad', timeoutMs: 10_000 },
      },
    });
    const rSecond = (await waitForId(3)).result as {
      isError: boolean;
      structuredContent: { ok: boolean; cacheHit: boolean; depsSha256: string; durationMs: number };
    };
    const cacheRoundTripMs = performance.now() - tCache;
    assert.equal(rSecond.isError, false);
    assert.equal(rSecond.structuredContent.cacheHit, true);
    assert.equal(rSecond.structuredContent.depsSha256, rFirst.structuredContent.depsSha256);
    assert.ok(
      rSecond.structuredContent.durationMs < 10,
      `Expected <10 ms server cache hit, got ${rSecond.structuredContent.durationMs} ms (roundtrip ${cacheRoundTripMs.toFixed(1)} ms)`
    );

    // 1. Heavy render does NOT block ping, and render_scad({ action: 'cancel' }) aborts it cleanly
    send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: {
          code: heavyCode,
          requestKey: 'req_heavy_cancel',
          timeoutMs: 15_000,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 60));

    const tPing = performance.now();
    send({ jsonrpc: '2.0', id: 11, method: 'ping', params: {} });
    await waitForId(11, 2000);
    const pingMs = performance.now() - tPing;
    assert.ok(pingMs < 250, `Expected non-blocking ping <250 ms during heavy render, got ${pingMs.toFixed(1)} ms`);

    send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { action: 'cancel', requestKey: 'req_heavy_cancel' },
      },
    });
    const [cancelAck, cancelledRender] = await Promise.all([waitForId(12), waitForId(10)]);
    assert.equal((cancelAck.result as { structuredContent: { cancelled: boolean } }).structuredContent.cancelled, true);
    assert.equal(
      (cancelledRender.result as { structuredContent: { cancelled: boolean } }).structuredContent.cancelled,
      true
    );

    // 2. Preemptive supersedeKey aborts slow render and finishes fast replacement
    send({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { code: heavyCode, supersedeKey: 'slider_proj', timeoutMs: 15_000 },
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    send({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'render_scad',
        arguments: { code: 'cube([9, 9, 9]);', supersedeKey: 'slider_proj', timeoutMs: 10_000 },
      },
    });
    const [supersededRes, winnerRes] = await Promise.all([waitForId(20), waitForId(21)]);
    assert.equal(
      (supersededRes.result as { structuredContent: { superseded: boolean } }).structuredContent.superseded,
      true
    );
    assert.equal((winnerRes.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);

    // 3. MCP notifications/cancelled cancels matching in-flight JSON-RPC id
    send({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: 'preview_openscad',
        arguments: { code: heavyCode, timeoutMs: 15_000 },
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 30, reason: 'User aborted' },
    });
    const notifCancelled = (await waitForId(30)).result as {
      structuredContent: { cancelled: boolean };
    };
    assert.equal(notifCancelled.structuredContent.cancelled, true);

    // 4. Default OPENSCAD_RENDER_TIMEOUT_MS (250 ms) aborts heavy render and recovers for next render
    send({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: {
        name: 'preview_openscad',
        arguments: { code: heavyCode },
      },
    });
    const timedOutRes = (await waitForId(40)).result as {
      isError: boolean;
      structuredContent: { ok: boolean; timedOut: boolean };
    };
    assert.equal(timedOutRes.isError, true);
    assert.equal(timedOutRes.structuredContent.ok, false);
    assert.equal(timedOutRes.structuredContent.timedOut, true);

    send({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: {
        name: 'preview_openscad',
        arguments: { code: 'cube([12, 12, 12]);', timeoutMs: 10_000 },
      },
    });
    const recoveryRes = (await waitForId(41)).result as {
      isError: boolean;
      structuredContent: { ok: boolean; bounds: { size: [number, number, number] } };
    };
    assert.equal(recoveryRes.isError, false);
    assert.equal(recoveryRes.structuredContent.ok, true);
    assert.deepEqual(recoveryRes.structuredContent.bounds.size, [12, 12, 12]);

    // 5. Closing stdin tears down all worker threads and exits cleanly with code 0
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('MCP server did not exit cleanly on stdin close')), 3000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) {
      child.kill();
    }
  }
});

test('mcp-server render_scad save_snapshot validates PNG magic/IHDR/1 MiB cap, writes under PLUGIN_DATA/snapshots, and enforces FIFO-20', async () => {
  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-snap-'));
  const expectedSnapDir = join(tmpPluginData, 'snapshots');

  const makePng = (width: number, height: number, extraBytes = 0): string => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrLen = Buffer.alloc(4);
    ihdrLen.writeUInt32BE(13, 0);
    const ihdrType = Buffer.from('IHDR', 'ascii');
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    const ihdrCrc = Buffer.alloc(4);
    const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    const parts = [sig, ihdrLen, ihdrType, ihdrData, ihdrCrc];
    if (extraBytes > 0) parts.push(Buffer.alloc(extraBytes));
    parts.push(iend);
    return Buffer.concat(parts).toString('base64');
  };

  try {
    const validPngB64 = makePng(1280, 720);
    const oversizedPngB64 = makePng(1280, 720, 1024 * 1024);
    const badMagicB64 = Buffer.from('<html>not a png image at all 1234567890</html>').toString('base64');

    const requests: Array<Record<string, unknown>> = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'render_scad',
          arguments: { action: 'save_snapshot', displayName: 'bad.scad', pngBase64: badMagicB64 },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'render_scad',
          arguments: { action: 'save_snapshot', displayName: 'huge.scad', pngBase64: oversizedPngB64 },
        },
      },
    ];

    // Queue 22 valid snapshots to trigger FIFO-20 pruning over live stdio MCP
    for (let i = 1; i <= 22; i++) {
      requests.push({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: {
          name: 'render_scad',
          arguments: {
            action: 'save_snapshot',
            displayName: `pin_shot_${i}.scad`,
            pngBase64: validPngB64,
          },
        },
      });
    }

    const responses = await sendMcpRequests(serverPath, requests, 15000, {
      PLUGIN_DATA: tmpPluginData,
    });

    const badRes = responses.find((r) => r.id === 2)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; error: string };
    };
    assert.equal(badRes.isError, true);
    assert.equal(badRes.structuredContent.ok, false);
    assert.match(badRes.structuredContent.error, /magic signature/i);

    const hugeRes = responses.find((r) => r.id === 3)?.result as {
      isError: boolean;
      structuredContent: { ok: boolean; error: string };
    };
    assert.equal(hugeRes.isError, true);
    assert.equal(hugeRes.structuredContent.ok, false);
    assert.match(hugeRes.structuredContent.error, /1 MiB/i);

    const savedPaths: string[] = [];
    for (let i = 1; i <= 22; i++) {
      const okRes = responses.find((r) => r.id === 100 + i)?.result as {
        isError: boolean;
        structuredContent: {
          ok: boolean;
          snapshotPath: string;
          width: number;
          height: number;
          bytes: number;
        };
      };
      assert.equal(okRes.isError, false);
      assert.equal(okRes.structuredContent.ok, true);
      assert.equal(okRes.structuredContent.width, 1280);
      assert.equal(okRes.structuredContent.height, 720);
      assert.ok(okRes.structuredContent.snapshotPath.startsWith(expectedSnapDir));
      savedPaths.push(okRes.structuredContent.snapshotPath);
    }

    const remainingPngs = readdirSync(expectedSnapDir).filter((f) => f.endsWith('.png'));
    assert.equal(remainingPngs.length, 20);
    assert.equal(existsSync(savedPaths[0]), false, 'oldest snapshot #1 should be evicted');
    assert.equal(existsSync(savedPaths[1]), false, 'oldest snapshot #2 should be evicted');
    assert.equal(existsSync(savedPaths[2]), true, 'snapshot #3 should remain');
    assert.equal(existsSync(savedPaths[21]), true, 'newest snapshot #22 should remain');
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
  }
});

test('repository files, manifests, and built plugin outputs declare MIT License, SPDX identifier, and copyright holder', () => {
  const rootLicense = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  const pluginLicense = readFileSync(join(PLUGIN_DIR, 'LICENSE'), 'utf8');
  assert.match(rootLicense, /^MIT License\b/);
  assert.match(rootLicense, /Copyright \(c\) 2026 Hugo Drumond Jacob/);
  assert.equal(pluginLicense, rootLicense);

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    license?: string;
    author?: string;
  };
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.author, 'Hugo Drumond Jacob');

  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8')) as {
    license?: string;
    author?: { name?: string };
  };
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.author?.name, 'Hugo Drumond Jacob');

  const strictJsonOrLicenseFiles = new Set([
    'LICENSE',
    'antigravity-plugin/LICENSE',
    'package.json',
    'antigravity-plugin/plugin.json',
    'antigravity-plugin/mcp_config.json',
  ]);
  const trackedFiles = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f.length > 0 && !strictJsonOrLicenseFiles.has(f));
  assert.ok(trackedFiles.length >= 30, `expected tracked files, got ${trackedFiles.length}`);

  for (const relPath of trackedFiles) {
    const content = readFileSync(join(ROOT, relPath), 'utf8');
    assert.ok(
      content.includes('Copyright (c) 2026 Hugo Drumond Jacob'),
      `${relPath} missing copyright holder header`
    );
    assert.ok(
      content.includes('SPDX-License-Identifier: MIT'),
      `${relPath} missing SPDX-License-Identifier: MIT`
    );
  }

  for (const builtRel of [
    'scripts/mcp-server.mjs',
    'scripts/wasm-worker.mjs',
    'scripts/run-mcp-server.sh',
    'scripts/viewer.html',
  ]) {
    const builtContent = readFileSync(join(PLUGIN_DIR, builtRel), 'utf8');
    assert.ok(
      builtContent.includes('Copyright (c) 2026 Hugo Drumond Jacob'),
      `antigravity-plugin/${builtRel} missing copyright holder header`
    );
    assert.ok(
      builtContent.includes('SPDX-License-Identifier: MIT'),
      `antigravity-plugin/${builtRel} missing SPDX-License-Identifier: MIT`
    );
  }
});

function openMcpSession(serverPath: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const child = spawn('node', [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR, ...extraEnv },
  });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  const buffered = new Map<number, Record<string, unknown>>();
  let nextId = 1;
  let lineBuf = '';

  child.stdout.on('data', (chunk: Buffer) => {
    lineBuf += chunk.toString('utf8');
    const lines = lineBuf.split('\n');
    lineBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const msgId = parsed.id as number | undefined;
      if (msgId !== undefined) {
        const resolveWaiter = pending.get(msgId);
        if (resolveWaiter) {
          pending.delete(msgId);
          resolveWaiter(parsed);
        } else {
          buffered.set(msgId, parsed);
        }
      }
    }
  });

  const call = (
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20_000
  ): Promise<Record<string, unknown>> => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const existing = buffered.get(id);
    if (existing) {
      buffered.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise((resolveDone, rejectDone) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectDone(new Error(`Timed out waiting for MCP response to ${method} (id=${id})`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveDone(msg);
      });
    });
  };

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 20_000
  ): Promise<{
    isError: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent: Record<string, unknown>;
  }> => {
    const resp = await call('tools/call', { name, arguments: args }, timeoutMs);
    assert.ok(resp.result, `Expected tool result for ${name}, got ${JSON.stringify(resp)}`);
    return resp.result as {
      isError: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
    };
  };

  const close = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
        resolveExit();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveExit();
      });
      child.stdin.end();
    });
  };

  return { call, callTool, close };
}

test('mcp-server exposes strictly 6 tools (4 model-facing + 2 app-only) with all 12 consolidated render_scad actions and parameter schemas', async () => {
  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const session = openMcpSession(serverPath);
  try {
    await session.call('initialize', { protocolVersion: '2025-03-26' });
    const listResp = await session.call('tools/list', {});
    const tools = (listResp.result as { tools: Array<Record<string, unknown>> }).tools;
    assert.equal(tools.length, 6, 'Strictly 6 tools must be exposed (zero new visibility:app tools)');
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'preview_openscad',
        'diff_openscad',
        'export_openscad',
        'list_openscad_libraries',
        'view_scad_file',
        'render_scad',
      ]
    );

    const renderTool = tools.find((t) => t.name === 'render_scad')!;
    const props = (
      renderTool.inputSchema as { properties: Record<string, { enum?: string[] }> }
    ).properties;
    assert.deepEqual(props.action.enum, [
      'render',
      'export',
      'cancel',
      'save_snapshot',
      'list_iterations',
      'get_iteration',
      'diff_iterations',
      'clear_iterations',
      'restore_iteration',
      'save_pins',
      'get_iteration_diff_context',
      'migrate_history_metadata',
    ]);
    for (const key of [
      'recordTrigger',
      'iterationLabel',
      'modelKey',
      'iterationId',
      'fromIterationId',
      'toIterationId',
      'mode',
      'ref',
      'expectedCurrentDepsSha256',
      'force',
      'pins',
      'iterationIds',
      'targetIterationId',
      'maxChars',
    ]) {
      assert.ok(props[key], `render_scad inputSchema missing property "${key}"`);
    }
  } finally {
    await session.close();
  }
});

test('mcp-server enforces iteration recording trigger matrix, dedup, error ticks, and cross-restart persistence', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live recording trigger test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-iter-rec-'));

  try {
    const s1 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    let modelKey = '';
    let v1Id = '';
    let v5ErrId = '';
    try {
      await s1.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // v1 via preview_openscad (llm)
      const rV1 = await s1.callTool('preview_openscad', {
        code: 'cube([10, 10, 10]);',
        displayName: 'trigger_box.scad',
      });
      assert.equal(rV1.isError, false);
      modelKey = String(rV1.structuredContent.modelKey);
      assert.match(modelKey, /^[0-9a-f]{64}$/);

      // Duplicate consecutive depsSha256 -> deduplicated (still 1 entry)
      const rDup = await s1.callTool('preview_openscad', {
        code: 'cube([10, 10, 10]);',
        displayName: 'trigger_box.scad',
      });
      const dupIters = (rDup.structuredContent.timeline as { iterations: Array<{ id: string }> })
        .iterations;
      assert.equal(dupIters.length, 1);

      // v2 via preview_openscad (llm)
      await s1.callTool('preview_openscad', {
        code: 'cube([15, 10, 10]);',
        displayName: 'trigger_box.scad',
      });

      // Live slider drag (no recordTrigger) -> MUST NOT record
      const rDrag = await s1.callTool('render_scad', {
        code: 'cube([17, 10, 10]);',
        displayName: 'trigger_box.scad',
      });
      assert.equal(rDrag.structuredContent.timeline, undefined);

      // Spoofed recordTrigger='llm' from iframe -> MUST NOT record
      const rSpoof = await s1.callTool('render_scad', {
        code: 'cube([18, 10, 10]);',
        displayName: 'trigger_box.scad',
        recordTrigger: 'llm',
      });
      assert.equal(rSpoof.structuredContent.timeline, undefined);

      // view_scad_file -> MUST NOT record
      await s1.callTool('view_scad_file', {
        file: { name: 'trigger_box.scad', resourceUri: 'antigravity-file://9/trigger_box.scad' },
      });

      // v3 via manual Render click
      await s1.callTool('render_scad', {
        code: 'cube([20, 10, 10]);',
        displayName: 'trigger_box.scad',
        recordTrigger: 'manual',
      });

      // v4 via Customizer Save
      await s1.callTool('render_scad', {
        code: 'w = 24; // [10:40]\ncube([w, 10, 10]);',
        displayName: 'trigger_box.scad',
        recordTrigger: 'customizer_save',
      });

      // v5 syntax error tick (status: 'error')
      const rErr = await s1.callTool('preview_openscad', {
        code: 'cube([25, 10, 10]',
        displayName: 'trigger_box.scad',
      });
      assert.equal(rErr.isError, true);
      assert.equal(rErr.structuredContent.ok, false);
      const iters = (
        rErr.structuredContent.timeline as {
          iterations: Array<{ id: string; label: string; trigger: string; status: string }>;
        }
      ).iterations;
      assert.equal(iters.length, 5);
      assert.deepEqual(
        iters.map((it) => `${it.label}:${it.trigger}:${it.status}`),
        ['v1:llm:ok', 'v2:llm:ok', 'v3:manual:ok', 'v4:customizer_save:ok', 'v5:llm:error']
      );
      v1Id = iters[0].id;
      v5ErrId = iters[4].id;
    } finally {
      await s1.close();
    }

    // Restart MCP server with identical PLUGIN_DATA and verify reload + error tick handling
    const s2 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await s2.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      const listed = await s2.callTool('render_scad', { action: 'list_iterations', modelKey });
      assert.equal(listed.isError, false);
      assert.equal((listed.structuredContent.iterations as unknown[]).length, 5);

      const gotV1 = await s2.callTool('render_scad', {
        action: 'get_iteration',
        modelKey,
        iterationId: v1Id,
      });
      assert.equal(gotV1.isError, false);
      assert.equal(gotV1.structuredContent.status, 'ok');
      assert.ok(String(gotV1.structuredContent.dataText).includes('OFF'));
      assert.equal(gotV1.structuredContent.sourceCode, 'cube([10, 10, 10]);');

      const gotV5 = await s2.callTool('render_scad', {
        action: 'get_iteration',
        modelKey,
        iterationId: v5ErrId,
      });
      assert.equal(gotV5.isError, false);
      assert.equal(gotV5.structuredContent.status, 'error');
      assert.ok(gotV5.structuredContent.errorSummary);
      assert.equal(gotV5.structuredContent.sourceCode, 'cube([25, 10, 10]');

      const diffErr = await s2.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: v1Id,
        toIterationId: v5ErrId,
      });
      assert.equal(diffErr.isError, true);
      assert.equal(diffErr.structuredContent.ok, false);
      assert.match(String(diffErr.structuredContent.error), /error iteration/i);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
  }
});

test('mcp-server live 3-way CSG diff (diff_openscad & diff_iterations), internal cavity, Git HEAD baseline, non-manifold fallback, overlay mode, and 2D SVG diff', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live 3-way CSG / 2D SVG MCP test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-diff3-data-'));
  const tmpRepo = mkdtempSync(join(tmpdir(), 'openscad-mcp-diff3-repo-'));

  try {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    const partPath = join(tmpRepo, 'block.scad');
    writeFileSync(partPath, 'cube(20);\n'); // 8000 mm^3 at HEAD
    execFileSync('git', ['add', 'block.scad'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base block'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });

    const cavityBossCode =
      'difference() { union() { cube(20); translate([20, 5, 5]) cube(10); } translate([5, 5, 5]) cube(10); }\n';
    writeFileSync(partPath, cavityBossCode);

    const openNonManifoldCode =
      'polyhedron(points=[[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]], faces=[[0,3,2,1],[0,1,5,4],[2,3,7,6],[1,2,6,5],[0,4,7,3]]);\n';

    const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await session.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // 1. Upgraded diff_openscad on Git-tracked file with internal cavity + boss (read-only)
      const gitDiff = await session.callTool('diff_openscad', { filePath: partPath });
      assert.equal(gitDiff.isError, false);
      const gd = gitDiff.structuredContent;
      assert.equal(gd.isDiff, true);
      assert.equal(gd.headRef, 'HEAD');
      assert.equal(gd.computationMode, 'csg3');
      assert.ok(String(gd.dataText).includes('OFF'));
      assert.ok(String(gd.headDataText).includes('OFF'));
      assert.ok(String(gd.unchangedDataText).includes('OFF'));
      assert.ok(String(gd.addedDataText).includes('OFF'));
      assert.ok(String(gd.removedDataText).includes('OFF'));
      const stats = gd.diffStats as {
        deltaSize: [number, number, number];
        unchangedVolumeMm3: number;
        addedVolumeMm3: number;
        removedVolumeMm3: number;
        removedTriangles: number;
      };
      assert.ok(stats.removedTriangles > 0);
      assert.ok(Math.abs(stats.unchangedVolumeMm3 - 7000) < 1);
      assert.ok(Math.abs(stats.addedVolumeMm3 - 1000) < 1);
      assert.ok(Math.abs(stats.removedVolumeMm3 - 1000) < 1);
      assert.deepEqual(stats.deltaSize, [10, 0, 0]);

      // 2. Preview working tree records v1 with synthetic Git HEAD prepended at index 0
      const previewRec = await session.callTool('preview_openscad', { filePath: partPath });
      const modelKey = String(previewRec.structuredContent.modelKey);
      const v1Id = String(previewRec.structuredContent.iterationId);
      const tl = previewRec.structuredContent.timeline as {
        hasGitHead: boolean;
        iterations: Array<{ id: string; label: string }>;
      };
      assert.equal(tl.hasGitHead, true);
      assert.deepEqual(
        tl.iterations.map((it) => `${it.id}:${it.label}`),
        ['git_head:HEAD', `${v1Id}:v1`]
      );

      // 3. diff_iterations (git_head -> v1) in both 'overlay' and 'csg3' modes
      const iterOverlay = await session.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: 'git_head',
        toIterationId: v1Id,
        mode: 'overlay',
      });
      assert.equal(iterOverlay.isError, false);
      assert.equal(iterOverlay.structuredContent.computationMode, 'overlay');
      assert.equal(iterOverlay.structuredContent.fromLabel, 'HEAD');
      assert.equal(iterOverlay.structuredContent.toLabel, 'v1');
      assert.ok(String(iterOverlay.structuredContent.dataText).includes('OFF'));
      assert.ok(String(iterOverlay.structuredContent.headDataText).includes('OFF'));

      const iterCsg3 = await session.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: 'git_head',
        toIterationId: v1Id,
        mode: 'csg3',
      });
      assert.equal(iterCsg3.isError, false);
      assert.equal(iterCsg3.structuredContent.computationMode, 'csg3');
      assert.ok(String(iterCsg3.structuredContent.removedDataText).includes('OFF'));
      const iterStats = iterCsg3.structuredContent.diffStats as {
        removedVolumeMm3: number;
        addedVolumeMm3: number;
      };
      assert.ok(Math.abs(iterStats.removedVolumeMm3 - 1000) < 1);
      assert.ok(Math.abs(iterStats.addedVolumeMm3 - 1000) < 1);

      // 4. Non-manifold auto-fallback
      const nmDiff = await session.callTool('diff_openscad', {
        beforeCode: openNonManifoldCode,
        afterCode: 'cube(20);',
        displayName: 'open_mesh.scad',
      });
      assert.equal(nmDiff.isError, false);
      assert.equal(nmDiff.structuredContent.ok, true);
      assert.equal(nmDiff.structuredContent.computationMode, 'overlay');
      assert.equal(nmDiff.structuredContent.fallbackReason, 'non_manifold');

      // 5. 2D SVG diff with empty removed channel ("not a 2D object" -> "")
      const svgDiff = await session.callTool('diff_openscad', {
        beforeCode: 'square(10);',
        afterCode: 'square(20);',
        displayName: 'plate2d.scad',
      });
      assert.equal(svgDiff.isError, false);
      assert.equal(svgDiff.structuredContent.mode, '2d');
      assert.equal(svgDiff.structuredContent.format, 'svg');
      assert.equal(svgDiff.structuredContent.computationMode, 'csg3');
      assert.ok(String(svgDiff.structuredContent.unchangedDataText).includes('<path'));
      assert.ok(String(svgDiff.structuredContent.addedDataText).includes('<path'));
      assert.equal(svgDiff.structuredContent.removedDataText, '');
    } finally {
      await session.close();
    }
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('mcp-server consolidated actions: restore_iteration drift guard, save_pins persistence, get_iteration_diff_context, clear_iterations, save_snapshot iterationLabel, and cross-restart iter: deferred mesh', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live consolidated actions test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-actions-data-'));
  const tmpProj = mkdtempSync(join(tmpdir(), 'openscad-mcp-actions-proj-'));

  const makePng = (): string => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrLen = Buffer.alloc(4);
    ihdrLen.writeUInt32BE(13, 0);
    const ihdrType = Buffer.from('IHDR', 'ascii');
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(320, 0);
    ihdrData.writeUInt32BE(240, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 6;
    const ihdrCrc = Buffer.alloc(4);
    const iend = Buffer.from([
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]).toString('base64');
  };

  try {
    const scadPath = join(tmpProj, 'bracket.scad');
    const otherPath = join(tmpProj, 'other.scad');
    const v1Code = 'width = 10;\ncube([width, 10, 10]);\n';
    const v2Code = 'width = 25;\ncube([width, 10, 10]);\n';
    const driftedCode = 'width = 99; // external edit\ncube([width, 10, 10]);\n';
    writeFileSync(scadPath, v1Code, 'utf8');
    writeFileSync(otherPath, 'cube(5);\n', 'utf8');

    let modelKey = '';
    let v1Id = '';
    let hugeDeferredId = '';

    // Session 1: record v1, v2, large >750 KiB mesh, save_pins, diff context, snapshot tag, security checks
    const s1 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await s1.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      const rV1 = await s1.callTool('preview_openscad', { filePath: scadPath });
      modelKey = String(rV1.structuredContent.modelKey);
      v1Id = String(rV1.structuredContent.iterationId);

      const rOther = await s1.callTool('preview_openscad', { filePath: otherPath });
      const liveOtherProjId = String(rOther.structuredContent.projectId);

      const rHuge = await s1.callTool('preview_openscad', {
        code: 'sphere(r=20, $fn=180);',
        displayName: 'huge_mesh.scad',
      });
      assert.equal(rHuge.isError, false);
      assert.equal(rHuge.structuredContent.meshDeferred, true, 'Large >750 KiB OFF must defer');
      assert.equal(rHuge.structuredContent.dataText, undefined);
      hugeDeferredId = String(rHuge.structuredContent.deferredMeshId ?? '');
      assert.match(hugeDeferredId, /^iter:[0-9a-f]{64}:iter_\d{4,}_[0-9a-f]{8}$/);

      // Update file on disk to v2 and record
      writeFileSync(scadPath, v2Code, 'utf8');
      await s1.callTool('preview_openscad', { filePath: scadPath });

      // Live mismatched projectId rejected
      const mismatchRes = await s1.callTool('render_scad', {
        action: 'restore_iteration',
        modelKey,
        iterationId: v1Id,
        projectId: liveOtherProjId,
        force: true,
      });
      assert.equal(mismatchRes.isError, true);
      assert.match(String(mismatchRes.structuredContent.error), /does not match modelKey/i);

      // save_pins
      const savedPins = await s1.callTool('render_scad', {
        action: 'save_pins',
        modelKey,
        pins: [
          {
            uid: 'pin_hist',
            number: 1,
            point: [5, 5, 10],
            normal: [0, 0, 1],
            faceLabel: '+Z top',
            boundsOffsets: null,
            note: 'Chamfer top edge from v1',
            priorTurn: false,
            iterationId: v1Id,
            iterationIndex: 1,
            iterationLabel: 'v1',
            diffRangeLabel: 'v1→v2',
            diffRole: 'removed',
          },
        ],
      });
      assert.equal(savedPins.isError, false);
      assert.equal(savedPins.structuredContent.savedCount, 1);

      // get_iteration_diff_context
      const diffCtx = await s1.callTool('render_scad', {
        action: 'get_iteration_diff_context',
        modelKey,
        iterationIds: [v1Id],
      });
      assert.equal(diffCtx.isError, false);
      const diffs = diffCtx.structuredContent.diffs as Array<{ unifiedDiff: string }>;
      assert.equal(diffs.length, 1);
      assert.ok(diffs[0].unifiedDiff.includes('--- v1'));
      assert.ok(diffs[0].unifiedDiff.includes('+++ v2'));
      assert.ok(diffs[0].unifiedDiff.includes('@@'));

      // save_snapshot with iterationLabel
      const snapTagged = await s1.callTool('render_scad', {
        action: 'save_snapshot',
        displayName: 'bracket.scad',
        iterationLabel: 'v1→v2',
        pngBase64: makePng(),
      });
      assert.equal(snapTagged.isError, false);
      assert.match(String(snapTagged.structuredContent.snapshotPath), /-bracket-v1-to-v2\.png$/);

      // Path traversal modelKey rejected
      const traversalRes = await s1.callTool('render_scad', {
        action: 'clear_iterations',
        modelKey: '../escape',
      });
      assert.equal(traversalRes.isError, true);
    } finally {
      await s1.close();
    }

    // Introduce external disk drift before Session 2 (cold server restart!)
    writeFileSync(scadPath, driftedCode, 'utf8');

    const s2 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await s2.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // Fetch >750 KiB iter: deferred mesh on a COLD restart (empty RAM cache)
      const deferredReload = await s2.callTool('render_scad', { deferredMeshId: hugeDeferredId });
      assert.equal(deferredReload.isError, false);
      assert.equal(deferredReload.structuredContent.ok, true);
      assert.ok(String(deferredReload.structuredContent.dataText).includes('OFF'));
      assert.ok(
        Buffer.byteLength(String(deferredReload.structuredContent.dataText), 'utf8') > 750 * 1024
      );

      // list_iterations reloads persisted pins across restart
      const listReload = await s2.callTool('render_scad', { action: 'list_iterations', modelKey });
      const persistedPins = listReload.structuredContent.persistedPins as Array<{
        uid: string;
        diffRole?: string;
      }>;
      assert.equal(persistedPins.length, 1);
      assert.equal(persistedPins[0].uid, 'pin_hist');
      assert.equal(persistedPins[0].diffRole, 'removed');

      // Issue #81: restore_iteration on a workspace file WITHOUT an authorized session projectId MUST be refused
      const unauthRestore = await s2.callTool('render_scad', {
        action: 'restore_iteration',
        modelKey,
        iterationId: v1Id,
        force: true,
      });
      assert.equal(unauthRestore.isError, true);
      assert.equal(unauthRestore.structuredContent.ok, false);
      assert.match(String(unauthRestore.structuredContent.error), /authorized session projectId/i);
      assert.equal(readFileSync(scadPath, 'utf8'), driftedCode, 'Unauthorized restore must not overwrite disk');

      // Authorize scadPath in s2 by previewing v2 (deduped against existing v2), then re-introduce disk drift
      writeFileSync(scadPath, v2Code, 'utf8');
      const reAuthPreview = await s2.callTool('preview_openscad', { filePath: scadPath });
      assert.equal(reAuthPreview.isError, false);
      const s2ProjectId = String(reAuthPreview.structuredContent.projectId);
      assert.ok(s2ProjectId.startsWith('proj_'));
      writeFileSync(scadPath, driftedCode, 'utf8');

      // restore_iteration WITH authorized projectId and WITHOUT force detects drift cleanly without overwriting disk
      const driftRes = await s2.callTool('render_scad', {
        action: 'restore_iteration',
        modelKey,
        projectId: s2ProjectId,
        iterationId: v1Id,
      });
      assert.equal(driftRes.isError, false);
      assert.equal(driftRes.structuredContent.ok, true);
      assert.equal(driftRes.structuredContent.restored, false);
      assert.equal(driftRes.structuredContent.driftDetected, true);
      assert.equal(driftRes.structuredContent.sourceCode, v1Code);
      assert.equal(driftRes.structuredContent.label, 'v1');
      assert.match(String(driftRes.structuredContent.currentDepsSha256), /^[0-9a-f]{64}$/);
      assert.equal(readFileSync(scadPath, 'utf8'), driftedCode, 'Drift guard must not overwrite disk');

      // restore_iteration WITH authorized projectId and force: true atomically restores v1Code on disk
      const forceRes = await s2.callTool('render_scad', {
        action: 'restore_iteration',
        modelKey,
        projectId: s2ProjectId,
        iterationId: v1Id,
        force: true,
      });
      assert.equal(forceRes.isError, false);
      assert.equal(forceRes.structuredContent.ok, true);
      assert.equal(forceRes.structuredContent.restored, true);
      assert.equal(forceRes.structuredContent.driftDetected, false);
      assert.equal(readFileSync(scadPath, 'utf8'), v1Code);

      // clear_iterations clears persisted timeline
      const clearRes = await s2.callTool('render_scad', { action: 'clear_iterations', modelKey });
      assert.equal(clearRes.structuredContent.cleared, true);
      const afterClear = await s2.callTool('render_scad', { action: 'list_iterations', modelKey });
      assert.equal((afterClear.structuredContent.iterations as unknown[]).length, 0);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpProj, { recursive: true, force: true });
  }
});

test('mcp-server standalone CLI HTML embeds tracked timeline capped at <=10 iterations while keeping live structuredContent lean', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live standalone HTML timeline test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-html10-data-'));
  const previewTmpBase = join(tmpdir(), 'openscad-preview');
  mkdirSync(previewTmpBase, { recursive: true });
  const tmpHtmlDir = realpathSync(mkdtempSync(join(previewTmpBase, 'openscad-mcp-html10-out-')));
  const htmlPath = join(tmpHtmlDir, 'timeline_cli.html');

  const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
  try {
    await session.call('initialize', { protocolVersion: '2025-03-26', capabilities: {} });

    let lastRes:
      | {
          isError: boolean;
          structuredContent: Record<string, unknown>;
        }
      | undefined;

    for (let i = 1; i <= 12; i++) {
      lastRes = await session.callTool('preview_openscad', {
        code: `cube([${10 + i}, 10, 10]);`,
        displayName: 'cli_timeline.scad',
        outputHtmlPath: htmlPath,
      });
      assert.equal(lastRes.isError, false);
    }

    assert.ok(lastRes);
    assert.equal(lastRes.structuredContent.previewHtmlPath, htmlPath);
    const liveTl = lastRes.structuredContent.timeline as {
      iterations: Array<{ label: string }>;
      standaloneEntries?: unknown;
    };
    assert.equal(liveTl.iterations.length, 12);
    // Live MCP JSON-RPC payload MUST NOT bloat with standalone entries
    assert.equal(liveTl.standaloneEntries, undefined);
    assert.equal(lastRes.structuredContent.standaloneTimeline, undefined);

    const htmlText = readFileSync(htmlPath, 'utf8');
    assert.ok(Buffer.byteLength(htmlText, 'utf8') < 10 * 1024 * 1024);

    const match = htmlText.match(
      /window\.__OPENSCAD_PRELOADED_PAYLOAD__\s*=\s*(\{[\s\S]*?\});<\/script>/
    );
    assert.ok(match, 'Standalone HTML must contain window.__OPENSCAD_PRELOADED_PAYLOAD__');
    const preloaded = JSON.parse(match[1]) as {
      timeline?: { standaloneEntries?: Array<{ label: string; dataText?: string; sourceCode?: string }> };
      standaloneTimeline?: Array<{ label: string; dataText?: string; sourceCode?: string }>;
    };

    const entries = preloaded.timeline?.standaloneEntries ?? [];
    const topLevelEntries = preloaded.standaloneTimeline ?? [];
    assert.equal(entries.length, 10, 'Standalone HTML timeline must be capped at 10 iterations');
    assert.equal(topLevelEntries.length, 10);
    assert.deepEqual(
      entries.map((e) => e.label),
      ['v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11', 'v12']
    );
    assert.deepEqual(
      topLevelEntries.map((e) => e.label),
      ['v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11', 'v12']
    );
    assert.ok(entries[0].dataText?.includes('OFF'));
    assert.ok(entries[9].sourceCode?.includes('22'));
  } finally {
    await session.close();
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpHtmlDir, { recursive: true, force: true });
  }
});

test('mcp-server list_iterations({ displayName, code }) hydrates file-backed history & Git HEAD for view_scad_file without raw filePath', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live view_scad_file history lookup test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-fileopen-data-'));
  const tmpRepo = mkdtempSync(join(tmpdir(), 'openscad-mcp-fileopen-repo-'));

  try {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    const dirA = join(tmpRepo, 'lamp_a');
    const dirB = join(tmpRepo, 'lamp_b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const lampA = join(dirA, 'flower_abajour.scad');
    const lampB = join(dirB, 'flower_abajour.scad');
    writeFileSync(lampA, 'cylinder(h=25, r=12);\n', 'utf8');
    writeFileSync(lampB, 'cube([15, 15, 15]);\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init lamps'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });

    const lampAV2 = 'cylinder(h=35, r=16);\n';
    writeFileSync(lampA, lampAV2, 'utf8');

    let modelKeyA = '';
    let modelKeyB = '';

    // Session 1: agent previews both lamp_a and lamp_b
    const s1 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await s1.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });
      const rA = await s1.callTool('preview_openscad', { filePath: lampA });
      assert.equal(rA.isError, false);
      modelKeyA = String(rA.structuredContent.modelKey);

      const rB = await s1.callTool('preview_openscad', { filePath: lampB });
      assert.equal(rB.isError, false);
      modelKeyB = String(rB.structuredContent.modelKey);
      assert.notEqual(modelKeyA, modelKeyB);
    } finally {
      await s1.close();
    }

    // Session 2 (cold restart simulating user clicking flower_abajour.scad in Antigravity -> view_scad_file)
    const s2 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await s2.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      const resolvedA = await s2.callTool('render_scad', {
        action: 'list_iterations',
        displayName: 'flower_abajour.scad',
        code: lampAV2,
      });
      assert.equal(resolvedA.isError, false);
      assert.equal(resolvedA.structuredContent.ok, true);
      assert.equal(resolvedA.structuredContent.modelKey, modelKeyA);
      assert.equal(resolvedA.structuredContent.hasGitHead, true);
      assert.equal(resolvedA.structuredContent.isInline, false);
      const itersA = resolvedA.structuredContent.iterations as Array<{ id: string; label: string }>;
      assert.equal(itersA.length, 2);
      assert.equal(itersA[0].id, 'git_head');
      assert.equal(itersA[1].label, 'v1');

      // Ensure no raw filesystem path leaked in structuredContent
      assert.equal(
        JSON.stringify(resolvedA.structuredContent).includes(tmpRepo),
        false,
        'list_iterations must not leak raw filesystem paths to iframe'
      );

      // Unknown file name cleanly returns empty history (not an error)
      const unknownRes = await s2.callTool('render_scad', {
        action: 'list_iterations',
        displayName: 'never_seen_before.scad',
        code: 'sphere(5);\n',
      });
      assert.equal(unknownRes.isError, false);
      assert.equal((unknownRes.structuredContent.iterations as unknown[]).length, 0);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('mcp-server revision changeDescription: schema maxLength=200, clamping, auto-fallback, Git HEAD commit subject, diff_iterations/diff_openscad propagation, and viewer.html Diff panel UI', async (t) => {
  const hasWasm =
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.js')) &&
    existsSync(join(PLUGIN_DIR, 'wasm/openscad.wasm'));
  if (!hasWasm) {
    t.skip('Skipping live changeDescription test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  // Verify built viewer.html exposes Diff panel Revision Notes & HUD description elements
  const viewerHtml = readFileSync(join(PLUGIN_DIR, 'scripts/viewer.html'), 'utf8');
  assert.ok(viewerHtml.includes('id="history-diff-notes"'), 'viewer.html missing #history-diff-notes');
  assert.ok(viewerHtml.includes('id="hud-change-desc"'), 'viewer.html missing #hud-change-desc');
  assert.ok(viewerHtml.includes('timeline-tick-desc'), 'viewer.html missing .timeline-tick-desc');
  assert.ok(viewerHtml.includes('history-note-badge-to'), 'viewer.html missing .history-note-badge-to');
  assert.ok(viewerHtml.includes('history-note-badge-from'), 'viewer.html missing .history-note-badge-from');

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-mcp-desc-data-'));
  const tmpRepo = mkdtempSync(join(tmpdir(), 'openscad-mcp-desc-repo-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    const partPath = join(tmpRepo, 'spacer.scad');
    writeFileSync(partPath, 'height = 10;\ncube([20, 20, height]);\n', 'utf8');
    execFileSync('git', ['add', 'spacer.scad'], { cwd: tmpRepo, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial 10 mm spacer plate'], {
      cwd: tmpRepo,
      env: gitEnv,
      stdio: 'ignore',
    });

    const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await session.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // 1. Verify tools/list advertises changeDescription (maxLength: 200) on preview_openscad & render_scad
      const listResp = await session.call('tools/list', {});
      const listRes = listResp.result as {
        tools: Array<{
          name: string;
          inputSchema: { properties: Record<string, { type?: string; maxLength?: number }> };
        }>;
      };
      const previewTool = listRes.tools.find((tool) => tool.name === 'preview_openscad');
      const renderTool = listRes.tools.find((tool) => tool.name === 'render_scad');
      assert.equal(previewTool?.inputSchema.properties.changeDescription?.type, 'string');
      assert.equal(previewTool?.inputSchema.properties.changeDescription?.maxLength, 200);
      assert.equal(renderTool?.inputSchema.properties.changeDescription?.type, 'string');
      assert.equal(renderTool?.inputSchema.properties.changeDescription?.maxLength, 200);

      // 2. v1 with explicit changeDescription
      writeFileSync(partPath, 'height = 14;\ncube([20, 20, height]);\n', 'utf8');
      const r1 = await session.callTool('preview_openscad', {
        filePath: partPath,
        changeDescription: 'Raised spacer height to 14 mm for M3 clearance',
      });
      assert.equal(r1.isError, false);
      const modelKey = String(r1.structuredContent.modelKey);
      const v1Id = String(r1.structuredContent.iterationId);
      assert.equal(r1.structuredContent.description, 'Raised spacer height to 14 mm for M3 clearance');

      // 3. v2 with oversized > 200 char changeDescription -> strictly clamped <= 200 chars
      const over200 = `Widened base flange ${'with reinforced ribs and chamfered corners '.repeat(6)}`;
      assert.ok(over200.length > 200);
      writeFileSync(partPath, 'height = 14;\ncube([26, 26, height]);\n', 'utf8');
      const r2 = await session.callTool('preview_openscad', {
        filePath: partPath,
        changeDescription: over200,
      });
      assert.equal(r2.isError, false);
      const v2Id = String(r2.structuredContent.iterationId);
      const v2Desc = String(r2.structuredContent.description ?? '');
      assert.ok(v2Desc.length > 0 && v2Desc.length <= 200, `Expected <= 200 chars, got ${v2Desc.length}`);
      assert.ok(v2Desc.endsWith('…'));

      // 4. v3 omitting changeDescription -> automatic parameter delta fallback
      writeFileSync(partPath, 'height = 18;\ncube([26, 26, height]);\n', 'utf8');
      const r3 = await session.callTool('preview_openscad', { filePath: partPath });
      assert.equal(r3.isError, false);
      const v3Id = String(r3.structuredContent.iterationId);
      assert.equal(r3.structuredContent.description, 'Updated height (14 → 18)');

      // 5. list_iterations exposes Git HEAD commit subject and all persisted revision descriptions
      const listed = await session.callTool('render_scad', {
        action: 'list_iterations',
        modelKey,
      });
      assert.equal(listed.isError, false);
      const iters = listed.structuredContent.iterations as Array<{
        id: string;
        label: string;
        description?: string;
      }>;
      assert.equal(iters.length, 4);
      assert.equal(iters[0].id, 'git_head');
      assert.equal(iters[0].description, 'Initial 10 mm spacer plate');
      assert.equal(iters[1].description, 'Raised spacer height to 14 mm for M3 clearance');
      assert.equal(iters[2].description, v2Desc);
      assert.equal(iters[3].description, 'Updated height (14 → 18)');

      // 6. get_iteration returns description
      const fetchedV1 = await session.callTool('render_scad', {
        action: 'get_iteration',
        modelKey,
        iterationId: v1Id,
      });
      assert.equal(fetchedV1.isError, false);
      assert.equal(
        fetchedV1.structuredContent.description,
        'Raised spacer height to 14 mm for M3 clearance'
      );

      // 7. diff_iterations returns fromDescription and toDescription for Diff panel display
      const iterDiff = await session.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: v1Id,
        toIterationId: v3Id,
        mode: 'csg3',
      });
      assert.equal(iterDiff.isError, false);
      assert.equal(
        iterDiff.structuredContent.fromDescription,
        'Raised spacer height to 14 mm for M3 clearance'
      );
      assert.equal(iterDiff.structuredContent.toDescription, 'Updated height (14 → 18)');

      // 8. diff_iterations from git_head uses commit subject as fromDescription
      const headIterDiff = await session.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: 'git_head',
        toIterationId: v2Id,
        mode: 'overlay',
      });
      assert.equal(headIterDiff.isError, false);
      assert.equal(headIterDiff.structuredContent.fromDescription, 'Initial 10 mm spacer plate');
      assert.equal(headIterDiff.structuredContent.toDescription, v2Desc);

      // 9. diff_openscad against Git HEAD also populates fromDescription & toDescription
      const gitDiff = await session.callTool('diff_openscad', { filePath: partPath });
      assert.equal(gitDiff.isError, false);
      assert.equal(gitDiff.structuredContent.fromDescription, 'Initial 10 mm spacer plate');
      assert.equal(gitDiff.structuredContent.toDescription, 'Updated height (14 → 18)');
    } finally {
      await session.close();
    }
  } finally {
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('export_openscad exports directly via bundled OpenSCAD WASM (STL/ASCII/3MF/OBJ/OFF/CSG/SVG/DXF), enforces containment & non-overwrite, and SKILL/rules mandate WASM-first export', async (t) => {
  // 1. Verify SKILL.md and rules/openscad-authoring.md both mandate WASM-first export unless user explicitly requests local OpenSCAD
  const skillText = readFileSync(
    join(PLUGIN_DIR, 'skills', 'openscad-preview', 'SKILL.md'),
    'utf8'
  );
  const ruleText = readFileSync(join(PLUGIN_DIR, 'rules', 'openscad-authoring.md'), 'utf8');
  assert.match(skillText, /export_openscad/);
  assert.match(skillText, /WebAssembly|WASM/i);
  assert.match(skillText, /local.*openscad|local installation of OpenSCAD/i);
  assert.match(ruleText, /export_openscad/);
  assert.match(ruleText, /WebAssembly|WASM/i);
  assert.match(ruleText, /local.*openscad|local installation of OpenSCAD/i);

  const serverPath = join(PLUGIN_DIR, 'scripts', 'mcp-server.mjs');
  const wasmBinary = join(PLUGIN_DIR, 'wasm', 'openscad.wasm');
  if (!existsSync(serverPath) || !existsSync(wasmBinary)) {
    t.skip('Skipping live export_openscad test because antigravity-plugin/wasm/ is not populated');
    return;
  }

  const tmpWork = mkdtempSync(join(tmpdir(), 'openscad-export-work-'));
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-export-data-'));
  const tmpOutside = mkdtempSync(join(tmpdir(), 'openscad-export-outside-'));
  try {
    const modelPath = join(tmpWork, 'bracket.scad');
    writeFileSync(
      modelPath,
      [
        'view = "print_plate"; // [print_plate:Print Plate, assembled:Assembled]',
        'height = (view == "print_plate") ? 6 : 14;',
        'color("steelblue") cube([20, 12, height]);',
      ].join('\n'),
      'utf8'
    );
    const model2dPath = join(tmpWork, 'plate2d.scad');
    writeFileSync(model2dPath, 'difference() { square([30, 15]); translate([5, 5]) circle(r=3); }', 'utf8');

    const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await session.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // 2. Verify tools/list exposes export_openscad with WASM-first description
      const listResp = await session.call('tools/list', {});
      const listRes = listResp.result as {
        tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
      };
      const exportTool = listRes.tools.find((tool) => tool.name === 'export_openscad');
      assert.ok(exportTool, 'tools/list must expose export_openscad');
      assert.match(exportTool.description ?? '', /WebAssembly/i);
      assert.match(exportTool.description ?? '', /explicitly asks to use a local OpenSCAD/i);

      const textOf = (r: { content: Array<{ type: string; text: string }> }): string =>
        r.content[0]?.text ?? '';

      // 3. Default binary STL export next to bracket.scad (unrecorded -> bracket_v1_print_plate.stl, with Customizer override)
      const stlRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        overrides: { view: 'print_plate' },
      });
      assert.equal(stlRes.isError, false, `STL export failed: ${textOf(stlRes)}`);
      assert.equal(stlRes.structuredContent.engine, 'wasm');
      assert.equal(stlRes.structuredContent.format, 'stl');
      assert.equal(stlRes.structuredContent.exportFormat, 'binstl');
      assert.equal(stlRes.structuredContent.versionLabel, 'v1');
      assert.equal(stlRes.structuredContent.viewName, 'print_plate');
      const defaultStlPath = stlRes.structuredContent.outputPath as string;
      assert.equal(defaultStlPath, join(realpathSync(tmpWork), 'bracket_v1_print_plate.stl'));
      assert.ok(existsSync(defaultStlPath));
      assert.ok((stlRes.structuredContent.byteSize as number) > 84);
      const stlBounds = stlRes.structuredContent.bounds as { size: [number, number, number] };
      assert.deepEqual(stlBounds.size, [20, 12, 6]);
      assert.match(textOf(stlRes), /OpenSCAD WASM \(manifold\)/);

      // 4. Existing file appends _YYYYMMDD_hhmmss when overwrite is false; view override changes view suffix; overwrite: true replaces in place; explicit versionLabel works
      const secondExportRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
      });
      assert.equal(secondExportRes.isError, false, `Timestamped export failed: ${textOf(secondExportRes)}`);
      const tsPath1 = secondExportRes.structuredContent.outputPath as string;
      assert.notEqual(tsPath1, defaultStlPath);
      assert.match(
        tsPath1,
        new RegExp(`^${realpathSync(tmpWork).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]bracket_v1_print_plate_\\d{8}_\\d{6}\\.stl$`)
      );
      assert.ok(existsSync(tsPath1));
      assert.ok(existsSync(defaultStlPath));

      // Explicit outputPath collision: custom.stl -> custom_YYYYMMDD_hhmmss.stl
      const custom1Res = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: 'custom.stl',
      });
      assert.equal(custom1Res.isError, false);
      assert.equal(custom1Res.structuredContent.outputPath, join(realpathSync(tmpWork), 'custom.stl'));
      const custom2Res = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: 'custom.stl',
      });
      assert.equal(custom2Res.isError, false);
      assert.match(
        custom2Res.structuredContent.outputPath as string,
        /[/\\]custom_\d{8}_\d{6}\.stl$/
      );

      // View override selects bracket_v1_assembled.stl; overwrite: true replaces in place
      const assembledRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        overrides: { view: 'assembled' },
      });
      assert.equal(assembledRes.isError, false, `Assembled STL failed: ${textOf(assembledRes)}`);
      assert.equal(assembledRes.structuredContent.viewName, 'assembled');
      assert.equal(
        assembledRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v1_assembled.stl')
      );
      const assembledBounds = assembledRes.structuredContent.bounds as { size: [number, number, number] };
      assert.deepEqual(assembledBounds.size, [20, 12, 14]);

      const overwriteRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        overwrite: true,
        overrides: { view: 'assembled' },
      });
      assert.equal(overwriteRes.isError, false, `Overwrite STL failed: ${textOf(overwriteRes)}`);
      assert.equal(
        overwriteRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v1_assembled.stl')
      );

      const explicitVerRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        versionLabel: '3',
      });
      assert.equal(explicitVerRes.isError, false, `Explicit versionLabel STL failed: ${textOf(explicitVerRes)}`);
      assert.equal(explicitVerRes.structuredContent.versionLabel, 'v3');
      assert.equal(explicitVerRes.structuredContent.viewName, 'print_plate');
      assert.equal(
        explicitVerRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v3_print_plate.stl')
      );

      // 5. Nested workspace exports: ASCII STL, 3MF (with -O exportOptions), OBJ, OFF, CSG
      const asciiRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'asciistl',
        outputPath: 'exports/v1/bracket_ascii.stl',
      });
      assert.equal(asciiRes.isError, false, `ASCII STL failed: ${textOf(asciiRes)}`);
      const asciiText = readFileSync(asciiRes.structuredContent.outputPath as string, 'utf8');
      assert.ok(asciiText.startsWith('solid '), 'ASCII STL must begin with "solid "');

      const threeMfRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: '3mf',
        outputPath: 'exports/v1/bracket.3mf',
        exportOptions: {
          unit: 'millimeter',
          colorMode: 'model',
          decimalPrecision: 6,
          addMetaData: true,
          title: 'Bracket V1',
          designer: 'Hugo',
        },
      });
      assert.equal(threeMfRes.isError, false, `3MF failed: ${textOf(threeMfRes)}`);
      const threeMfBytes = readFileSync(threeMfRes.structuredContent.outputPath as string);
      assert.equal(threeMfBytes[0], 0x50, '3MF must be a ZIP archive (PK header)');
      assert.equal(threeMfBytes[1], 0x4b);

      const objRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'obj',
        outputPath: 'exports/v1/bracket.obj',
      });
      assert.equal(objRes.isError, false);
      assert.ok((objRes.structuredContent.byteSize as number) > 20);

      const offRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'off',
        outputPath: 'exports/v1/bracket.off',
      });
      assert.equal(offRes.isError, false);
      assert.ok(readFileSync(offRes.structuredContent.outputPath as string, 'utf8').includes('OFF'));

      const csgRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'csg',
        outputPath: 'exports/v1/bracket.csg',
      });
      assert.equal(csgRes.isError, false);
      assert.ok(readFileSync(csgRes.structuredContent.outputPath as string, 'utf8').includes('cube('));

      // 6. 2D exports: SVG (with -O exportOptions) and DXF
      const svgRes = await session.callTool('export_openscad', {
        filePath: model2dPath,
        format: 'svg',
        outputPath: 'exports/plate2d.svg',
        exportOptions: { fill: true, fillColor: '#2563eb', stroke: true, strokeWidth: 0.5 },
      });
      assert.equal(svgRes.isError, false, `SVG failed: ${textOf(svgRes)}`);
      assert.ok(readFileSync(svgRes.structuredContent.outputPath as string, 'utf8').includes('<svg'));

      const dxfRes = await session.callTool('export_openscad', {
        filePath: model2dPath,
        format: 'dxf',
        outputPath: 'exports/plate2d.dxf',
      });
      assert.equal(dxfRes.isError, false, `DXF failed: ${textOf(dxfRes)}`);
      assert.ok(readFileSync(dxfRes.structuredContent.outputPath as string, 'utf8').includes('SECTION'));

      // 7. Inline code exports strictly into ${PLUGIN_DATA}/exports with versioned filename (inline_ball_v1.stl)
      const inlineRes = await session.callTool('export_openscad', {
        code: 'sphere(r=5, $fn=24);',
        displayName: 'inline_ball.scad',
        format: 'stl',
      });
      assert.equal(inlineRes.isError, false, `Inline STL failed: ${textOf(inlineRes)}`);
      const inlinePath = inlineRes.structuredContent.outputPath as string;
      assert.equal(inlinePath, join(realpathSync(tmpPluginData), 'exports', 'inline_ball_v1.stl'));

      // 8. Security guards: traversal, mismatched extension, symlink target, symlink ancestor, inline outside write
      const traversalRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: join(tmpOutside, 'escape.stl'),
      });
      assert.equal(traversalRes.isError, true);
      assert.match(textOf(traversalRes), /outside the authorized workspace/i);

      const badExtRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: 'wrong.txt',
      });
      assert.equal(badExtRes.isError, true);
      assert.match(textOf(badExtRes), /does not match requested format/i);

      const symlinkTarget = join(tmpWork, 'sym_target.stl');
      symlinkSync(join(tmpOutside, 'real.stl'), symlinkTarget);
      const symTargetRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: symlinkTarget,
        overwrite: true,
      });
      assert.equal(symTargetRes.isError, true);
      assert.match(textOf(symTargetRes), /symlink/i);

      const symlinkDir = join(tmpWork, 'sym_dir');
      symlinkSync(tmpOutside, symlinkDir);
      const symDirRes = await session.callTool('export_openscad', {
        filePath: modelPath,
        format: 'stl',
        outputPath: join(symlinkDir, 'nested.stl'),
      });
      assert.equal(symDirRes.isError, true);
      assert.match(textOf(symDirRes), /symlink|outside/i);

      const inlineOutsideRes = await session.callTool('export_openscad', {
        code: 'cube(5);',
        format: 'stl',
        outputPath: join(tmpWork, 'sneak.stl'),
      });
      assert.equal(inlineOutsideRes.isError, true);
      assert.match(textOf(inlineOutsideRes), /outside the plugin exports directory/i);

      // 9. Syntax error refuses to write any file
      const failPath = join(tmpWork, 'broken.stl');
      const errRes = await session.callTool('export_openscad', {
        code: 'cube(10',
        format: 'stl',
        outputPath: join(tmpPluginData, 'exports', 'broken.stl'),
      });
      assert.equal(errRes.isError, true);
      assert.equal(existsSync(failPath), false);
      assert.equal(existsSync(join(tmpPluginData, 'exports', 'broken.stl')), false);

      // 10. Viewer Export STL button (#btn-export-stl) + render_scad({ action: 'export' }) with version tracking
      const viewerHtml = readFileSync(join(PLUGIN_DIR, 'scripts', 'viewer.html'), 'utf8');
      assert.ok(viewerHtml.includes('id="btn-export-stl"'), 'viewer.html must include #btn-export-stl');
      assert.ok(
        viewerHtml.includes('btn-inline-spinner'),
        'viewer.html must style non-blocking inline export spinner'
      );
      const viewerSrc = readFileSync(join(ROOT, 'src', 'mcp-app', 'viewer', 'viewerExport.ts'), 'utf8');
      const exportFnMatch = viewerSrc.match(
        /async function exportStlToWorkspace[\s\S]*?async function triggerExport/
      );
      assert.ok(exportFnMatch, 'exportStlToWorkspace must exist in src/mcp-app/viewer/viewerExport.ts');
      assert.equal(
        exportFnMatch[0].includes('setSpinner('),
        false,
        'exportStlToWorkspace must NOT block the viewport UI with the modal #spinner overlay'
      );

      // Preview bracket.scad first to record v1 and obtain authorized projectId + persisted modelKey
      const previewRes = await session.callTool('preview_openscad', { filePath: modelPath });
      assert.equal(previewRes.isError, false);
      const projectId = previewRes.structuredContent.projectId as string;
      const modelKey = previewRes.structuredContent.modelKey as string;
      const v1IterId = previewRes.structuredContent.iterationId as string;
      assert.ok(projectId && modelKey && v1IterId);

      // Clicking Export STL saves bracket_v1_print_plate.stl right next to bracket.scad in the workspace
      const viewerExportRes = await session.callTool('render_scad', {
        action: 'export',
        projectId,
        exportFormat: 'stl',
        overwrite: true,
        overrides: { view: 'print_plate' },
      });
      assert.equal(viewerExportRes.isError, false, `Viewer export failed: ${textOf(viewerExportRes)}`);
      assert.equal(viewerExportRes.structuredContent.savedToWorkspace, true);
      assert.equal(viewerExportRes.structuredContent.versionLabel, 'v1');
      assert.equal(viewerExportRes.structuredContent.viewName, 'print_plate');
      assert.equal(
        viewerExportRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v1_print_plate.stl')
      );

      // view_scad_file (via persisted modelKey without projectId) also saves bracket_v1_print_plate.stl into workspace
      const byKeyExportRes = await session.callTool('render_scad', {
        action: 'export',
        modelKey,
        exportFormat: 'stl',
        overwrite: true,
      });
      assert.equal(byKeyExportRes.isError, false, `modelKey export failed: ${textOf(byKeyExportRes)}`);
      assert.equal(byKeyExportRes.structuredContent.savedToWorkspace, true);
      assert.equal(
        byKeyExportRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v1_print_plate.stl')
      );

      // Record v2 (wider 30 mm bracket) -> exports automatically advance to bracket_v2_print_plate.stl
      writeFileSync(
        modelPath,
        [
          'view = "print_plate";',
          'h = (view == "print_plate") ? 6 : 14;',
          'cube([30, 12, h]);',
        ].join('\n'),
        'utf8'
      );
      const previewV2Res = await session.callTool('preview_openscad', {
        filePath: modelPath,
        changeDescription: 'Widened bracket to 30 mm',
      });
      assert.equal(previewV2Res.isError, false);

      const v2ExportRes = await session.callTool('render_scad', {
        action: 'export',
        projectId,
        exportFormat: 'stl',
        overwrite: true,
      });
      assert.equal(v2ExportRes.isError, false, `v2 viewer export failed: ${textOf(v2ExportRes)}`);
      assert.equal(v2ExportRes.structuredContent.versionLabel, 'v2');
      assert.equal(v2ExportRes.structuredContent.viewName, 'print_plate');
      assert.equal(
        v2ExportRes.structuredContent.outputPath,
        join(realpathSync(tmpWork), 'bracket_v2_print_plate.stl')
      );
      assert.deepEqual(
        (v2ExportRes.structuredContent.bounds as { size: [number, number, number] }).size,
        [30, 12, 6]
      );

      // Historical export: exporting v1 via iterationId writes bracket_v1_print_plate_YYYYMMDD_hhmmss.stl (since bracket_v1_print_plate.stl already exists) with v1 geometry (20 mm wide)
      const histExportRes = await session.callTool('render_scad', {
        action: 'export',
        projectId,
        iterationId: v1IterId,
        exportFormat: 'stl',
      });
      assert.equal(histExportRes.isError, false, `Historical v1 export failed: ${textOf(histExportRes)}`);
      assert.equal(histExportRes.structuredContent.versionLabel, 'v1');
      assert.equal(histExportRes.structuredContent.viewName, 'print_plate');
      assert.match(
        histExportRes.structuredContent.outputPath as string,
        /[/\\]bracket_v1_print_plate_\d{8}_\d{6}\.stl$/
      );
      assert.deepEqual(
        (histExportRes.structuredContent.bounds as { size: [number, number, number] }).size,
        [20, 12, 6]
      );

      // Security: render_scad export MUST reject iframe-supplied outputPath and raw filePath
      const customPathRes = await session.callTool('render_scad', {
        action: 'export',
        projectId,
        exportFormat: 'stl',
        outputPath: join(tmpWork, 'arbitrary.stl'),
      });
      assert.equal(customPathRes.isError, true);
      assert.match(textOf(customPathRes), /Custom outputPath arguments are not allowed/i);

      const rawPathRes = await session.callTool('render_scad', {
        action: 'export',
        filePath: modelPath,
        exportFormat: 'stl',
      });
      assert.equal(rawPathRes.isError, true);
      assert.match(textOf(rawPathRes), /Raw filePath arguments are not allowed/i);

      // 11. Standalone TypeScript fallback script (skills/openscad-preview/scripts/export-wasm.ts)
      const exportScriptPath = join(
        PLUGIN_DIR,
        'skills',
        'openscad-preview',
        'scripts',
        'export-wasm.ts'
      );
      assert.ok(existsSync(exportScriptPath), 'export-wasm.ts fallback script must exist in skill');
      assert.match(skillText, /export-wasm\.ts/);
      assert.match(ruleText, /export-wasm\.ts/);

      const includePath = join(tmpWork, 'dims_cli.scad');
      writeFileSync(includePath, 'cli_w = 24;\n', 'utf8');
      const cliModelPath = join(tmpWork, 'cli_part.scad');
      writeFileSync(
        cliModelPath,
        'include <dims_cli.scad>\nview = "print_plate";\nh = (view == "print_plate") ? 5 : 12;\ncube([cli_w, 10, h]);\n',
        'utf8'
      );

      // Default sibling .stl export uses versioned + view filename cli_part_v1_assembled.stl when -D view="assembled" is passed
      const cliOutJson = execFileSync(
        'node',
        [exportScriptPath, cliModelPath, '-D', 'view="assembled"', '--json'],
        { encoding: 'utf8', env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR } }
      );
      const cliParsed = JSON.parse(cliOutJson.trim()) as {
        ok: boolean;
        engine: string;
        versionLabel: string;
        viewName: string;
        outputPath: string;
        byteSize: number;
        size: number[];
      };
      assert.equal(cliParsed.ok, true);
      assert.equal(cliParsed.engine, 'wasm');
      assert.equal(cliParsed.versionLabel, 'v1');
      assert.equal(cliParsed.viewName, 'assembled');
      assert.equal(cliParsed.outputPath, join(realpathSync(tmpWork), 'cli_part_v1_assembled.stl'));
      assert.ok(existsSync(cliParsed.outputPath));
      assert.ok(cliParsed.byteSize > 84);
      assert.deepEqual(cliParsed.size, [24, 10, 12]);

      // Repeating same view export without --overwrite appends _YYYYMMDD_hhmmss instead of failing or clobbering
      const cliSecondJson = execFileSync(
        'node',
        [exportScriptPath, cliModelPath, '-D', 'view="assembled"', '--json'],
        { encoding: 'utf8', env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR } }
      );
      const cliSecondParsed = JSON.parse(cliSecondJson.trim()) as {
        ok: boolean;
        outputPath: string;
      };
      assert.equal(cliSecondParsed.ok, true);
      assert.notEqual(cliSecondParsed.outputPath, cliParsed.outputPath);
      assert.match(cliSecondParsed.outputPath, /[/\\]cli_part_v1_assembled_\d{8}_\d{6}\.stl$/);
      assert.ok(existsSync(cliSecondParsed.outputPath));

      // --version 3 without -D uses model's default view="print_plate" -> cli_part_v3_print_plate.stl
      const cliV3Json = execFileSync(
        'node',
        [exportScriptPath, cliModelPath, '--version', '3', '--json'],
        { encoding: 'utf8', env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR } }
      );
      const cliV3Parsed = JSON.parse(cliV3Json.trim()) as {
        ok: boolean;
        versionLabel: string;
        viewName: string;
        outputPath: string;
      };
      assert.equal(cliV3Parsed.ok, true);
      assert.equal(cliV3Parsed.versionLabel, 'v3');
      assert.equal(cliV3Parsed.viewName, 'print_plate');
      assert.equal(
        cliV3Parsed.outputPath,
        join(realpathSync(tmpWork), 'cli_part_v3_print_plate.stl')
      );

      const cli3mfPath = join(tmpWork, 'cli_part.3mf');
      const cli3mfOut = execFileSync(
        'node',
        [exportScriptPath, cliModelPath, '-o', cli3mfPath, '--overwrite'],
        { encoding: 'utf8', env: { ...process.env, PLUGIN_ROOT: PLUGIN_DIR } }
      );
      assert.match(cli3mfOut, /OpenSCAD WASM \(manifold\)/);
      const cli3mfBytes = readFileSync(cli3mfPath);
      assert.equal(cli3mfBytes[0], 0x50);
      assert.equal(cli3mfBytes[1], 0x4b);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(tmpWork, { recursive: true, force: true });
    rmSync(tmpPluginData, { recursive: true, force: true });
    rmSync(tmpOutside, { recursive: true, force: true });
  }
});

test('Issue #75: Design History persists complete model parameter state across versions (added/removed/changed) and renders read-only Params side-by-side next to History', async (t) => {
  const serverPath = join(PLUGIN_DIR, 'scripts', 'mcp-server.mjs');
  const wasmBinary = join(PLUGIN_DIR, 'wasm', 'openscad.wasm');
  const viewerHtmlPath = join(PLUGIN_DIR, 'scripts', 'viewer.html');
  if (!existsSync(serverPath) || !existsSync(wasmBinary) || !existsSync(viewerHtmlPath)) {
    t.skip('Skipping live Issue #75 test because antigravity-plugin/ build artifacts are missing');
    return;
  }

  // 1. Verify viewer.html & styles.css side-by-side dual-drawer and parameter diff contracts
  const viewerHtml = readFileSync(viewerHtmlPath, 'utf8');
  assert.ok(viewerHtml.includes('id="customizer-readonly-badge"'), 'viewer.html must render Read-only badge');
  assert.ok(viewerHtml.includes('.dual-drawers-open'), 'viewer.html CSS must style side-by-side dual drawers');
  assert.ok(viewerHtml.includes('.param-field-added'), 'viewer.html CSS must style added parameter rows');
  assert.ok(viewerHtml.includes('.param-field-changed'), 'viewer.html CSS must style changed parameter rows');
  assert.ok(viewerHtml.includes('.param-field-removed'), 'viewer.html CSS must style removed parameter rows');

  const viewerTs = readFileSync(join(ROOT, 'src', 'mcp-app', 'viewer', 'viewerCustomizer.ts'), 'utf8');
  assert.ok(
    viewerTs.includes("setCustomizerDrawerOpen(true, 'history_auto')"),
    'viewerCustomizer.ts must auto-open read-only Params next to History when inspecting old versions'
  );
  assert.ok(
    !viewerTs.includes('if (!hidden && vstate.historyDrawerOpen) {\n    setHistoryDrawerOpen(false, true);'),
    'btnCustomizer must not close History drawer when opening Params'
  );

  const tmpWork = mkdtempSync(join(tmpdir(), 'openscad-issue75-work-'));
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-issue75-data-'));
  try {
    const modelPath = join(tmpWork, 'enclosure.scad');
    const v1Code = [
      '/* [Layout] */',
      'view = "assembly"; // [assembly, base, lid]',
      '/* [Dimensions] */',
      'width = 40; // [20:100]',
      'depth = 28; // [16:80]',
      'old_hole_d = 6; // [2:12]',
      'difference() {',
      '  cube([width, depth, view == "lid" ? 6 : 14]);',
      '  translate([width / 2, depth / 2, -1]) cylinder(h = 20, d = old_hole_d, $fn = 24);',
      '}',
    ].join('\n');

    const v2Code = [
      '/* [Layout] */',
      'view = "assembly"; // [assembly, base, lid]',
      '/* [Dimensions] */',
      'width = 56; // [20:100]',
      'depth = 28; // [16:80]',
      'chamfer = 2.5; // [0:0.5:8]',
      'enable_ribs = true;',
      'union() {',
      '  cube([width, depth, view == "lid" ? 7 : 18]);',
      '  if (enable_ribs) translate([chamfer, chamfer, 0]) cube([width - 2 * chamfer, 3, 22]);',
      '}',
    ].join('\n');

    const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await session.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // Record v1 with view="base" override
      writeFileSync(modelPath, v1Code, 'utf8');
      const r1 = await session.callTool('preview_openscad', {
        filePath: modelPath,
        overrides: { view: 'base' },
        changeDescription: 'Initial base enclosure with center hole',
      });
      assert.equal(r1.isError, false);
      const modelKey = r1.structuredContent.modelKey as string;
      const projectId = r1.structuredContent.projectId as string;
      const v1Id = r1.structuredContent.iterationId as string;
      assert.deepEqual(r1.structuredContent.parameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });

      // Record v2 with removed old_hole_d, changed width, added chamfer & enable_ribs, and view="lid" override
      writeFileSync(modelPath, v2Code, 'utf8');
      const r2 = await session.callTool('preview_openscad', {
        filePath: modelPath,
        overrides: { view: 'lid' },
        changeDescription: 'Widened enclosure, replaced hole with chamfered ribs',
      });
      assert.equal(r2.isError, false);
      const v2Id = r2.structuredContent.iterationId as string;
      assert.notEqual(v2Id, v1Id);
      assert.deepEqual(r2.structuredContent.parameterState, {
        view: 'lid',
        width: 56,
        depth: 28,
        chamfer: 2.5,
        enable_ribs: true,
      });

      const timeline = r2.structuredContent.timeline as {
        iterations: Array<{
          id: string;
          label: string;
          parameterState?: Record<string, unknown>;
          parameterCount?: number;
        }>;
      };
      assert.equal(timeline.iterations.length, 2);
      assert.deepEqual(timeline.iterations[0].parameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });
      assert.equal(timeline.iterations[0].parameterCount, 4);
      assert.deepEqual(timeline.iterations[1].parameterState, {
        view: 'lid',
        width: 56,
        depth: 28,
        chamfer: 2.5,
        enable_ribs: true,
      });
      assert.equal(timeline.iterations[1].parameterCount, 5);

      // get_iteration(v1) returns v1's exact full variables & overrides (not polluted by v2)
      const getV1 = await session.callTool('render_scad', {
        action: 'get_iteration',
        modelKey,
        iterationId: v1Id,
        projectId,
      });
      assert.equal(getV1.isError, false);
      assert.deepEqual(getV1.structuredContent.overrides, { view: 'base' });
      assert.deepEqual(getV1.structuredContent.parameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });
      const v1ParamNames = (getV1.structuredContent.parameters as Array<{ name: string }>).map(
        (p) => p.name
      );
      assert.deepEqual(v1ParamNames, ['view', 'width', 'depth', 'old_hole_d']);

      // diff_iterations(v1 -> v2) returns BOTH fromParameters/fromOverrides/fromParameterState and to parameters/overrides/parameterState
      const diffRes = await session.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: v1Id,
        toIterationId: v2Id,
        mode: 'overlay',
        projectId,
      });
      assert.equal(diffRes.isError, false);
      assert.deepEqual(diffRes.structuredContent.fromOverrides, { view: 'base' });
      assert.deepEqual(diffRes.structuredContent.fromParameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });
      assert.deepEqual(diffRes.structuredContent.overrides, { view: 'lid' });
      assert.deepEqual(diffRes.structuredContent.parameterState, {
        view: 'lid',
        width: 56,
        depth: 28,
        chamfer: 2.5,
        enable_ribs: true,
      });
      assert.deepEqual(
        (diffRes.structuredContent.fromParameters as Array<{ name: string }>).map((p) => p.name),
        ['view', 'width', 'depth', 'old_hole_d']
      );
      assert.deepEqual(
        (diffRes.structuredContent.parameters as Array<{ name: string }>).map((p) => p.name),
        ['view', 'width', 'depth', 'chamfer', 'enable_ribs']
      );

      // restore_iteration(v1) returns stored overrides & parameterState alongside sourceCode
      const restoreRes = await session.callTool('render_scad', {
        action: 'restore_iteration',
        modelKey,
        iterationId: v1Id,
        projectId,
        force: true,
      });
      assert.equal(restoreRes.isError, false);
      assert.equal(restoreRes.structuredContent.restored, true);
      assert.deepEqual(restoreRes.structuredContent.overrides, { view: 'base' });
      assert.deepEqual(restoreRes.structuredContent.parameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });
    } finally {
      await session.close();
    }

    // Standalone CLI client embeds parameters, overrides, and parameterState on every standalone timeline entry
    const cliSession = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await cliSession.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
      const cliPreview = await cliSession.callTool('preview_openscad', {
        filePath: modelPath,
        overrides: { view: 'base' },
      });
      assert.equal(cliPreview.isError, false);
      const htmlPath = cliPreview.structuredContent.previewHtmlPath as string;
      assert.ok(htmlPath && existsSync(htmlPath));
      const standaloneHtml = readFileSync(htmlPath, 'utf8');
      const payloadMatch = standaloneHtml.match(
        /window\.__OPENSCAD_PRELOADED_PAYLOAD__\s*=\s*(\{[\s\S]*?\});\s*<\/script>/
      );
      assert.ok(payloadMatch, 'Standalone HTML must embed preloaded payload');
      const preloaded = JSON.parse(payloadMatch[1]) as {
        timeline?: {
          standaloneEntries?: Array<{
            label: string;
            parameters?: Array<{ name: string }>;
            overrides?: Record<string, unknown>;
            parameterState?: Record<string, unknown>;
          }>;
        };
      };
      const entries = preloaded.timeline?.standaloneEntries ?? [];
      assert.ok(entries.length >= 2, `Expected >=2 standalone entries, got ${entries.length}`);
      assert.deepEqual(entries[0].overrides, { view: 'base' });
      assert.deepEqual(entries[0].parameterState, {
        view: 'base',
        width: 40,
        depth: 28,
        old_hole_d: 6,
      });
      assert.deepEqual(
        entries[0].parameters?.map((p) => p.name),
        ['view', 'width', 'depth', 'old_hole_d']
      );
      assert.deepEqual(entries[1].overrides, { view: 'lid' });
      assert.deepEqual(entries[1].parameterState, {
        view: 'lid',
        width: 56,
        depth: 28,
        chamfer: 2.5,
        enable_ribs: true,
      });
    } finally {
      await cliSession.close();
    }
  } finally {
    rmSync(tmpWork, { recursive: true, force: true });
    rmSync(tmpPluginData, { recursive: true, force: true });
  }
});

test('Issue #75 legacy workspaces: detects missing history metadata, migrates in background via migrate_history_metadata, and surfaces missing-metadata notes', async (t) => {
  const serverPath = join(PLUGIN_DIR, 'scripts', 'mcp-server.mjs');
  const wasmBinary = join(PLUGIN_DIR, 'wasm', 'openscad.wasm');
  const viewerHtmlPath = join(PLUGIN_DIR, 'scripts', 'viewer.html');
  if (!existsSync(serverPath) || !existsSync(wasmBinary) || !existsSync(viewerHtmlPath)) {
    t.skip('Skipping live legacy migration test because antigravity-plugin/ build artifacts are missing');
    return;
  }

  // Verify viewer.html exposes spinner banners + missing historical metadata callout classes
  const viewerHtml = readFileSync(viewerHtmlPath, 'utf8');
  assert.ok(viewerHtml.includes('id="history-migration-banner"'), 'viewer.html must include #history-migration-banner');
  assert.ok(viewerHtml.includes('id="customizer-migration-banner"'), 'viewer.html must include #customizer-migration-banner');
  assert.ok(viewerHtml.includes('history-migration-spinner'), 'viewer.html must include migration spinner');
  assert.ok(viewerHtml.includes('param-missing-metadata-note'), 'viewer.html must style missing historical metadata callout');
  assert.ok(viewerHtml.includes('No historical metadata'), 'viewer.html must display missing historical metadata note');

  const tmpWork = mkdtempSync(join(tmpdir(), 'openscad-legacy-mig-work-'));
  const tmpPluginData = mkdtempSync(join(tmpdir(), 'openscad-legacy-mig-data-'));
  try {
    const modelPath = join(tmpWork, 'legacy_part.scad');
    const session = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    let modelKey = '';
    let v1Id = '';
    let v2Id = '';
    try {
      await session.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      writeFileSync(modelPath, 'width = 36;\ndepth = 24;\ncube([width, depth, 10]);\n', 'utf8');
      const r1 = await session.callTool('preview_openscad', { filePath: modelPath });
      assert.equal(r1.isError, false);
      modelKey = r1.structuredContent.modelKey as string;
      v1Id = r1.structuredContent.iterationId as string;

      writeFileSync(modelPath, 'width = 52;\ndepth = 24;\nchamfer = 2;\ncube([width, depth, 12]);\n', 'utf8');
      const r2 = await session.callTool('preview_openscad', {
        filePath: modelPath,
        overrides: { width: 58 },
      });
      assert.equal(r2.isError, false);
      v2Id = r2.structuredContent.iterationId as string;
    } finally {
      await session.close();
    }

    // Mutate persisted store on disk to simulate an existing pre-1.9.0 workspace:
    // - Strip parameterState/parameterCount from manifest.json
    // - Strip v1 bundle metadata completely (no historical metadata available)
    // - Strip v2 bundle parameters/parameterState while keeping sourceCode + overrides (recoverable)
    const iterRoot = join(tmpWork, '.openscad_history', modelKey);
    const manifestPath = join(iterRoot, 'manifest.json');
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      iterations: Array<Record<string, unknown>>;
    };
    for (const it of rawManifest.iterations) {
      delete it.parameterState;
      delete it.parameterCount;
      delete it.parameterMetadataMissing;
    }
    writeFileSync(manifestPath, JSON.stringify(rawManifest), 'utf8');

    const v1BundlePath = join(iterRoot, 'items', `${v1Id}.bundle.json`);
    const v1Bundle = JSON.parse(readFileSync(v1BundlePath, 'utf8')) as Record<string, unknown>;
    v1Bundle.sourceCode = '';
    delete v1Bundle.parameters;
    delete v1Bundle.parameterState;
    v1Bundle.overrides = {};
    writeFileSync(v1BundlePath, JSON.stringify(v1Bundle), 'utf8');

    const v2BundlePath = join(iterRoot, 'items', `${v2Id}.bundle.json`);
    const v2Bundle = JSON.parse(readFileSync(v2BundlePath, 'utf8')) as Record<string, unknown>;
    delete v2Bundle.parameters;
    delete v2Bundle.parameterState;
    writeFileSync(v2BundlePath, JSON.stringify(v2Bundle), 'utf8');

    const session2 = openMcpSession(serverPath, { PLUGIN_DATA: tmpPluginData });
    try {
      await session2.call('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
      });

      // 1. list_iterations reports needsParameterMigration without blocking on bundle decompression
      const listBefore = await session2.callTool('render_scad', {
        action: 'list_iterations',
        modelKey,
      });
      assert.equal(listBefore.isError, false);
      assert.equal(listBefore.structuredContent.needsParameterMigration, true);
      assert.equal(listBefore.structuredContent.legacyMigrationCount, 2);

      // 2a. Unauthorized workspace migrate_history_metadata must be rejected until model is authorized in session2
      const unauthMigrate = await session2.callTool('render_scad', {
        action: 'migrate_history_metadata',
        modelKey,
      });
      assert.equal(unauthMigrate.isError, true);
      assert.match(String(unauthMigrate.structuredContent.error ?? ''), /authorized workspace session/i);

      // Authorize workspace in session2 via preview_openscad (deduped against v2 depsSha256)
      const reAuthPreview = await session2.callTool('preview_openscad', { filePath: modelPath });
      assert.equal(reAuthPreview.isError, false);

      // 2b. Background migrate_history_metadata converts v2 and marks v1 as missing metadata
      const migrated = await session2.callTool('render_scad', {
        action: 'migrate_history_metadata',
        modelKey,
      });
      assert.equal(migrated.isError, false);
      assert.equal(migrated.structuredContent.migratedCount, 1);
      assert.equal(migrated.structuredContent.missingCount, 1);
      assert.equal(migrated.structuredContent.needsParameterMigration, false);
      const iters = migrated.structuredContent.iterations as Array<{
        id: string;
        parameterState?: Record<string, unknown>;
        parameterMetadataMissing?: boolean;
      }>;
      assert.equal(iters.find((i) => i.id === v1Id)?.parameterMetadataMissing, true);
      assert.deepEqual(iters.find((i) => i.id === v2Id)?.parameterState, {
        width: 58,
        depth: 24,
        chamfer: 2,
      });

      // 3. Subsequent list_iterations reports migration complete (no longer pending)
      const listAfter = await session2.callTool('render_scad', {
        action: 'list_iterations',
        modelKey,
      });
      assert.equal(listAfter.isError, false);
      assert.equal(listAfter.structuredContent.needsParameterMigration, undefined);

      // 4. get_iteration(v1) and diff_iterations(v1 -> v2) propagate parameterMetadataMissing flags
      const getV1 = await session2.callTool('render_scad', {
        action: 'get_iteration',
        modelKey,
        iterationId: v1Id,
      });
      assert.equal(getV1.isError, false);
      assert.equal(getV1.structuredContent.parameterMetadataMissing, true);

      const diffV1V2 = await session2.callTool('render_scad', {
        action: 'diff_iterations',
        modelKey,
        fromIterationId: v1Id,
        toIterationId: v2Id,
        mode: 'overlay',
      });
      assert.equal(diffV1V2.isError, false);
      assert.equal(diffV1V2.structuredContent.fromParameterMetadataMissing, true);
      assert.equal(diffV1V2.structuredContent.parameterMetadataMissing, undefined);
    } finally {
      await session2.close();
    }
  } finally {
    rmSync(tmpWork, { recursive: true, force: true });
    rmSync(tmpPluginData, { recursive: true, force: true });
  }
});

test('CI stamps PR plugin artifacts with a SemVer dirty git version across plugin.json, mcp-server.mjs, viewer.html, and artifact name', async (t) => {
  const serverPath = join(PLUGIN_DIR, 'scripts', 'mcp-server.mjs');
  const viewerPath = join(PLUGIN_DIR, 'scripts', 'viewer.html');
  const stampScript = join(ROOT, 'scripts', 'stamp-artifact-version.mjs');
  if (!existsSync(serverPath) || !existsSync(viewerPath)) {
    t.skip('Skipping PR artifact stamp test because antigravity-plugin/scripts/ is not built');
    return;
  }

  const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('scripts/stamp-artifact-version.mjs'), 'ci.yml must invoke stamp-artifact-version.mjs');
  assert.ok(ciYml.includes('github.event.pull_request.head.sha'), 'ci.yml must pass PR head SHA');
  assert.ok(ciYml.includes('steps.prepare-artifact.outputs.artifact_name'), 'ci.yml must upload versioned PR artifact name');

  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-stamp-pr-'));
  try {
    const stageDir = join(tmpDir, 'artifact');
    mkdirSync(join(stageDir, 'scripts'), { recursive: true });
    writeFileSync(join(stageDir, 'plugin.json'), readFileSync(join(PLUGIN_DIR, 'plugin.json')));
    writeFileSync(join(stageDir, 'scripts', 'mcp-server.mjs'), readFileSync(serverPath));
    writeFileSync(join(stageDir, 'scripts', 'viewer.html'), readFileSync(viewerPath));
    const ghOutPath = join(tmpDir, 'github_output.txt');
    writeFileSync(ghOutPath, '', 'utf8');

    const baseVersion = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8')).version as string;
    execFileSync(
      'node',
      [stampScript, '--dir', stageDir, '--pr', '83', '--sha', 'deadbeef1234567890', '--github-output', ghOutPath],
      { encoding: 'utf8' }
    );

    const expectedDirty = `${baseVersion}-pr.83.gdeadbee-dirty`;
    assert.match(expectedDirty, /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/, 'dirty version must be valid SemVer 2.0.0');

    const stampedManifest = JSON.parse(readFileSync(join(stageDir, 'plugin.json'), 'utf8')) as { version: string };
    assert.equal(stampedManifest.version, expectedDirty);

    const stampedViewer = readFileSync(join(stageDir, 'scripts', 'viewer.html'), 'utf8');
    assert.ok(stampedViewer.includes(expectedDirty), 'viewer.html appInfo.version must be stamped');

    const ghOut = readFileSync(ghOutPath, 'utf8');
    assert.ok(
      ghOut.includes(`artifact_name=openscad-preview-antigravity-plugin-${expectedDirty}`),
      `Expected versioned artifact_name in GITHUB_OUTPUT, got:\n${ghOut}`
    );
    assert.ok(ghOut.includes(`plugin_version=${expectedDirty}`));

    // Verify live MCP initialize against the stamped server reports the dirty git version
    const session = openMcpSession(join(stageDir, 'scripts', 'mcp-server.mjs'));
    try {
      const init = await session.call('initialize', { protocolVersion: '2025-03-26' });
      const info = (init.result as { serverInfo: { name: string; version: string } }).serverInfo;
      assert.equal(info.name, 'openscad-preview');
      assert.equal(info.version, expectedDirty);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CI wraps artifact contents in <artifact_name>/ and scripts/download-pr-artifact.sh downloads & extracts PR artifacts cleanly', () => {
  const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(
    ciYml.includes('mv dist/artifact-stage/plugin "dist/artifact/$ARTIFACT_NAME"'),
    'ci.yml must stage plugin files inside dist/artifact/$ARTIFACT_NAME/ so zip entries live under <artifact_name>/'
  );
  assert.ok(
    ciYml.includes('test -f "dist/artifact/$ARTIFACT_NAME/plugin.json"'),
    'ci.yml must verify plugin.json inside dist/artifact/$ARTIFACT_NAME/'
  );

  const scriptPath = join(ROOT, 'scripts', 'download-pr-artifact.sh');
  assert.equal(existsSync(scriptPath), true, 'scripts/download-pr-artifact.sh must exist');

  // Syntax check
  execFileSync('bash', ['-n', scriptPath], { encoding: 'utf8' });

  // --help prints usage and exits 0
  const helpOut = execFileSync('bash', [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage:/);
  assert.match(helpOut, /download-pr-artifact\.sh/);

  // Invalid PR number exits non-zero
  assert.throws(
    () => execFileSync('bash', [scriptPath, 'not-a-number'], { encoding: 'utf8', stdio: 'pipe' }),
    /Invalid PR number/
  );

  const tmpDir = mkdtempSync(join(tmpdir(), 'openscad-dl-pr-test-'));
  try {
    const fakeBin = join(tmpDir, 'bin');
    const outNested = join(tmpDir, 'out-nested');
    const outLegacy = join(tmpDir, 'out-legacy');
    mkdirSync(fakeBin, { recursive: true });

    const artifactName = 'openscad-preview-antigravity-plugin-1.10.0-pr.97.g0386b0b-dirty';
    const fakeGhPath = join(fakeBin, 'gh');
    writeFileSync(
      fakeGhPath,
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  repo)
    echo "hugojacob/agy-openscad-extension"
    ;;
  pr)
    printf "0386b0b74b2bbafa66a9279cbce808f5528c0462\\tfeat/test\\tTest PR\\n"
    ;;
  api)
    if [[ "$2" == *"/actions/runs?"* ]]; then
      printf "52081410994\\tcompleted\\tsuccess\\thttps://github.com/hugojacob/agy-openscad-extension/actions/runs/52081410994\\n"
    elif [[ "$2" == *"/artifacts" ]]; then
      echo "${artifactName}"
    else
      exit 1
    fi
    ;;
  run)
    DIR=""
    while [ $# -gt 0 ]; do
      if [ "$1" = "--dir" ]; then
        DIR="$2"
        shift 2
      else
        shift
      fi
    done
    if [ "\${FAKE_ARTIFACT_LAYOUT:-nested}" = "nested" ]; then
      mkdir -p "\${DIR}/${artifactName}/scripts"
      printf '{"name":"openscad-preview","version":"1.10.0-pr.97.g0386b0b-dirty"}\\n' > "\${DIR}/${artifactName}/plugin.json"
      echo "// server" > "\${DIR}/${artifactName}/scripts/mcp-server.mjs"
    else
      mkdir -p "\${DIR}/scripts"
      printf '{"name":"openscad-preview","version":"1.10.0-pr.97.g0386b0b-dirty"}\\n' > "\${DIR}/plugin.json"
      echo "// server" > "\${DIR}/scripts/mcp-server.mjs"
    fi
    ;;
  *)
    exit 1
    ;;
esac
`,
      { encoding: 'utf8', mode: 0o755 }
    );

    const baseEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    };

    // 1. Nested artifact layout (<artifact_name>.zip => <artifact_name>/plugin.json) with #97 prefix
    const nestedOut = execFileSync('bash', [scriptPath, '#97', outNested], {
      encoding: 'utf8',
      env: { ...baseEnv, FAKE_ARTIFACT_LAYOUT: 'nested' },
    });
    const nestedDir = join(outNested, artifactName);
    assert.equal(existsSync(join(nestedDir, 'plugin.json')), true);
    assert.equal(existsSync(join(nestedDir, 'scripts', 'mcp-server.mjs')), true);
    assert.equal(existsSync(join(nestedDir, artifactName)), false, 'must not double-nest artifact directory');
    assert.match(nestedOut, /1\.10\.0-pr\.97\.g0386b0b-dirty/);
    assert.match(nestedOut, /agy plugin validate --strict /);
    assert.match(nestedOut, /agy plugin install /);
    assert.match(nestedOut, /agy plugin disable openscad-preview && agy plugin enable openscad-preview/);

    // 2. Legacy flat artifact layout fallback (plugin.json at zip root)
    execFileSync('bash', [scriptPath, '97', '--out', outLegacy, '--repo', 'hugojacob/agy-openscad-extension'], {
      encoding: 'utf8',
      env: { ...baseEnv, FAKE_ARTIFACT_LAYOUT: 'flat' },
    });
    const legacyDir = join(outLegacy, artifactName);
    assert.equal(existsSync(join(legacyDir, 'plugin.json')), true);
    assert.equal(existsSync(join(legacyDir, 'scripts', 'mcp-server.mjs')), true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});




