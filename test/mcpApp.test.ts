import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');

test('antigravity-plugin manifest, mcp_config, logo, and skill conform to Antigravity v1 spec', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName && manifest.description && manifest.version);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.logo)));

  const mcpCfg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers.openscad.command, 'node');
  assert.ok(
    mcpCfg.mcpServers.openscad.args.some((a: string) => a.includes('${PLUGIN_ROOT}/scripts/mcp-server.mjs'))
  );

  const skillPath = join(PLUGIN_DIR, 'skills/openscad-preview/SKILL.md');
  assert.ok(existsSync(skillPath));
  const skillText = readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\s*\nname:\s*openscad-preview\b/);
});

test('build-plugin builds valid mcp-server.mjs and single-file viewer.html under 10 MiB and passes MCP handshake', async () => {
  execFileSync('node', [join(ROOT, 'scripts/build-plugin.mjs')], { cwd: ROOT, stdio: 'pipe' });

  const serverPath = join(PLUGIN_DIR, 'scripts/mcp-server.mjs');
  const viewerPath = join(PLUGIN_DIR, 'scripts/viewer.html');
  assert.ok(existsSync(serverPath));
  assert.ok(existsSync(viewerPath));
  execFileSync('node', ['--check', serverPath]);

  const htmlBytes = readFileSync(viewerPath).byteLength;
  assert.ok(htmlBytes > 1000 && htmlBytes < 10 * 1024 * 1024, `viewer.html size=${htmlBytes}`);

  // Spawn MCP server over stdio and verify initialize, tools/list, resources/list, resources/read
  const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses: Array<Record<string, unknown>> = [];

  await new Promise<void>((resolveDone, rejectDone) => {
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
      if (responses.length >= 4) {
        resolveDone();
      }
    });
    child.on('error', rejectDone);

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://openscad/viewer.html' } },
    ];
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    setTimeout(() => rejectDone(new Error('Timed out waiting for MCP responses')), 5000);
  }).finally(() => {
    child.kill();
  });

  // 1. initialize
  const initRes = responses.find((r) => r.id === 1)?.result as Record<string, unknown>;
  assert.ok(initRes);
  assert.ok(
    ((initRes.capabilities as Record<string, unknown>).extensions as Record<string, unknown>)[
      'io.modelcontextprotocol/ui'
    ]
  );

  // 2. tools/list — verify aux_pane and file entrypoints
  const tools = (responses.find((r) => r.id === 2)?.result as { tools: Array<Record<string, unknown>> }).tools;
  const previewTool = tools.find((t) => t.name === 'preview_openscad');
  const fileTool = tools.find((t) => t.name === 'view_scad_file');
  const renderTool = tools.find((t) => t.name === 'render_scad');
  assert.ok(previewTool && fileTool && renderTool);

  const fileMeta = fileTool._meta as Record<string, Record<string, unknown>>;
  const fileEntrypoints = fileMeta['com.google.antigravity/ui'].entrypoints as Array<{
    type: string;
    extensions: string[];
  }>;
  assert.equal(fileEntrypoints[0].type, 'file');
  assert.deepEqual(fileEntrypoints[0].extensions, ['.scad']);

  // 4. resources/read — verify text/html;profile=mcp-app
  const contents = (
    responses.find((r) => r.id === 4)?.result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    }
  ).contents;
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(contents[0].text.includes('<!DOCTYPE html>'));
});
