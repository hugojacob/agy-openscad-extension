// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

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

test('antigravity-plugin manifest, mcp_config, logo, and skill conform to Antigravity v1 spec', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName && manifest.description && manifest.version);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.logo)));

  const mcpCfg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers.openscad.command, '/bin/sh');
  assert.ok(
    mcpCfg.mcpServers.openscad.args.some((a: string) =>
      a.includes('${PLUGIN_ROOT}/scripts/run-mcp-server.sh')
    )
  );

  const skillPath = join(PLUGIN_DIR, 'skills/openscad-preview/SKILL.md');
  assert.ok(existsSync(skillPath));
  const skillText = readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\s*\nname:\s*openscad-preview\b/);
});

test('build-plugin builds valid mcp-server.mjs, run-mcp-server.sh, and viewer.html under 10 MiB and passes MCP handshake', async () => {
  execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const workerPath = join(PLUGIN_DIR, 'scripts/wasm-worker.mjs');
  const launcherPath = join(PLUGIN_DIR, 'scripts/run-mcp-server.sh');
  const viewerPath = join(PLUGIN_DIR, 'scripts/viewer.html');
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

  const tools = (
    responses.find((r) => r.id === 2)?.result as { tools: Array<Record<string, unknown>> }
  ).tools;
  const previewTool = tools.find((t) => t.name === 'preview_openscad');
  const fileTool = tools.find((t) => t.name === 'view_scad_file');
  const renderTool = tools.find((t) => t.name === 'render_scad');
  assert.ok(previewTool && fileTool && renderTool);
  const renderProps = (renderTool.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.ok(renderProps.action && renderProps.requestKey && renderProps.supersedeKey && renderProps.pngBase64);
  assert.ok(renderProps.action.enum?.includes('save_snapshot'));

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
  const tmpOut = mkdtempSync(join(tmpdir(), 'scad-html-fallback-'));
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

