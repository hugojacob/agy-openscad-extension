#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'antigravity-plugin');
const SCRIPTS_DIR = join(PLUGIN_DIR, 'scripts');
const WASM_DST = join(PLUGIN_DIR, 'wasm');
const JS_LICENSE_BANNER = [
  '// Copyright (c) 2026 Hugo Drumond Jacob',
  '// SPDX-License-Identifier: MIT',
  '// Licensed under the MIT License. See LICENSE for details.',
].join('\n');

mkdirSync(SCRIPTS_DIR, { recursive: true });

function mergeNodeImports(rawStatements) {
  const bySpecifier = new Map();

  for (const stmt of rawStatements) {
    const match = stmt.match(/^\s*import\s+(type\s+)?([\s\S]*?)\s+from\s+['"](node:[^'"]+)['"];?\s*$/);
    if (!match || match[1]) {
      continue;
    }
    const clause = match[2].trim();
    const spec = match[3];
    let entry = bySpecifier.get(spec);
    if (!entry) {
      entry = { defaultName: null, namespaceName: null, named: new Set() };
      bySpecifier.set(spec, entry);
    }

    if (clause.startsWith('*')) {
      const nsMatch = clause.match(/^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (nsMatch) {
        entry.namespaceName = nsMatch[1];
      }
      continue;
    }

    const braceStart = clause.indexOf('{');
    const braceEnd = clause.lastIndexOf('}');
    if (braceStart !== -1 && braceEnd > braceStart) {
      const prefix = clause.slice(0, braceStart).replace(/,\s*$/, '').trim();
      if (prefix) {
        entry.defaultName = prefix;
      }
      const inside = clause.slice(braceStart + 1, braceEnd);
      for (const rawItem of inside.split(',')) {
        const cleaned = rawItem.replace(/\s+/g, ' ').trim();
        if (!cleaned || cleaned.startsWith('type ')) continue;
        entry.named.add(cleaned);
      }
    } else if (clause) {
      entry.defaultName = clause;
    }
  }

  const lines = [];
  for (const [spec, entry] of [...bySpecifier.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (entry.namespaceName) {
      lines.push(`import * as ${entry.namespaceName} from '${spec}';`);
    }
    const namedList = [...entry.named].sort();
    if (entry.defaultName && namedList.length > 0) {
      lines.push(`import ${entry.defaultName}, { ${namedList.join(', ')} } from '${spec}';`);
    } else if (entry.defaultName) {
      lines.push(`import ${entry.defaultName} from '${spec}';`);
    } else if (namedList.length > 0) {
      lines.push(`import { ${namedList.join(', ')} } from '${spec}';`);
    }
  }
  return lines;
}

function bundleOffline(entryPath, format, keepNodeBuiltins = false, addShebang = format !== 'iife') {
  const visited = new Set();
  const ordered = [];
  const nodeImports = [];

  function collect(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);

    const raw = readFileSync(abs, 'utf8');
    const js = stripTypeScriptTypes(raw, { mode: 'strip' });

    const importRe = /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/g;
    let match;
    while ((match = importRe.exec(js)) !== null) {
      const spec = match[2];
      if (spec.startsWith('node:')) {
        if (keepNodeBuiltins) {
          nodeImports.push(match[0]);
        }
        continue;
      }
      if (spec.startsWith('.')) {
        collect(resolve(dirname(abs), spec));
      }
    }
    ordered.push({ abs, js });
  }

  collect(entryPath);

  const chunks = [];
  if (keepNodeBuiltins && nodeImports.length > 0) {
    const merged = mergeNodeImports(nodeImports);
    if (merged.length > 0) {
      chunks.push(merged.join('\n'));
    }
  }

  for (const mod of ordered) {
    let code = mod.js;
    code = code.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
    code = code.replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '');
    code = code.replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '');
    chunks.push(`// --- ${mod.abs.replace(ROOT + '/', '')} ---\n${code}`);
  }

  if (format === 'iife') {
    return `${JS_LICENSE_BANNER}\n(() => {\n"use strict";\n${chunks.join('\n\n')}\n})();\n`;
  }
  return `${addShebang ? '#!/usr/bin/env node\n' : ''}${JS_LICENSE_BANNER}\n${chunks.join('\n\n')}\n`;
}

async function buildBundles() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    esbuild = null;
  }

  let viewerJs = '';
  if (esbuild) {
    console.log('[build-plugin] Using esbuild...');
    await esbuild.build({
      entryPoints: [join(ROOT, 'src/mcp-app/server.ts')],
      outfile: join(SCRIPTS_DIR, 'mcp-server.mjs'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      banner: { js: `#!/usr/bin/env node\n${JS_LICENSE_BANNER}` },
    });
    await esbuild.build({
      entryPoints: [join(ROOT, 'src/mcp-app/wasmWorker.ts')],
      outfile: join(SCRIPTS_DIR, 'wasm-worker.mjs'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      banner: { js: JS_LICENSE_BANNER },
    });
    const viewerResult = await esbuild.build({
      entryPoints: [join(ROOT, 'src/mcp-app/viewer.ts')],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      minify: process.argv.includes('--minify'),
      banner: { js: JS_LICENSE_BANNER },
    });
    viewerJs = viewerResult.outputFiles[0].text;
  } else {
    console.log('[build-plugin] esbuild not installed; using Node built-in TypeScript bundler...');
    const serverCode = bundleOffline(join(ROOT, 'src/mcp-app/server.ts'), 'esm', true, true);
    writeFileSync(join(SCRIPTS_DIR, 'mcp-server.mjs'), serverCode);
    const workerCode = bundleOffline(join(ROOT, 'src/mcp-app/wasmWorker.ts'), 'esm', true, false);
    writeFileSync(join(SCRIPTS_DIR, 'wasm-worker.mjs'), workerCode);
    viewerJs = bundleOffline(join(ROOT, 'src/mcp-app/viewer.ts'), 'iife', false, false);
  }

  chmodSync(join(SCRIPTS_DIR, 'mcp-server.mjs'), 0o755);

  const launcherSh = `#!/bin/sh
# Copyright (c) 2026 Hugo Drumond Jacob
# SPDX-License-Identifier: MIT
# Licensed under the MIT License. See LICENSE for details.

set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \\
    /opt/homebrew/bin/node \\
    /usr/local/bin/node \\
    /opt/nvm/current/bin/node \\
    "$HOME/.volta/bin/node" \\
    "$HOME/.fnm/current/bin/node" \\
    "$HOME/.nvm/current/bin/node"; do
    if [ -x "$candidate" ]; then
      printf '%s\\n' "$candidate"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    latest="$(ls -1d "$HOME/.nvm/versions/node"/v* 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$latest" ] && [ -x "$latest/bin/node" ]; then
      printf '%s\\n' "$latest/bin/node"
      return 0
    fi
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "openscad-preview: Node.js binary not found (checked PATH, /opt/homebrew/bin/node, /usr/local/bin/node, nvm, volta, fnm)" >&2
  exit 127
fi

if ! pwd -P >/dev/null 2>&1 || ! cd . 2>/dev/null; then
  cd "\${HOME:-/}" 2>/dev/null || cd /tmp 2>/dev/null || cd /
fi

exec "$NODE_BIN" "$SCRIPT_DIR/mcp-server.mjs" "$@"
`;
  writeFileSync(join(SCRIPTS_DIR, 'run-mcp-server.sh'), launcherSh);
  chmodSync(join(SCRIPTS_DIR, 'run-mcp-server.sh'), 0o755);

  const stylesCss = readFileSync(join(ROOT, 'src/webview/styles.css'), 'utf8');
  const safeViewerJs = viewerJs.replace(/<\/script>/gi, '<\\/script>');

  const viewerHtml = `<!DOCTYPE html>
<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OpenSCAD 3D Preview</title>
  <style>${stylesCss}</style>
</head>
<body>
  <div id="app">
    <header id="toolbar" class="toolbar">
      <div class="toolbar-group">
        <button id="btn-render" class="btn primary" title="Re-render">&#9654; Render</button>
        <button id="btn-send-agent" class="btn primary hidden" title="Send pins, coordinates, measurements &amp; annotated snapshot directly to the agent">Send to Agent</button>
        <button id="btn-send-new-thread" class="btn hidden" title="Send pins &amp; annotated snapshot to a new agent thread">New Thread</button>
        <button id="btn-attach" class="btn hidden" title="Attach model context, pins, measurements &amp; snapshot to chat">Attach</button>
      </div>
      <div class="toolbar-sep"></div>
      <div class="toolbar-group">
        <div id="view-menu-wrap" class="dropdown-wrap">
          <button id="btn-view" type="button" class="btn toggle" aria-haspopup="true" aria-expanded="false" title="Camera presets (1–7), Projection (P), Shortcuts (?)">View &#9662;</button>
          <div id="view-popover" class="display-popover hidden" role="menu">
            <button type="button" class="display-item preset" data-preset="iso" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Isometric</span><kbd class="display-kbd">1</kbd></button>
            <button type="button" class="display-item preset" data-preset="top" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Top (+Z)</span><kbd class="display-kbd">2</kbd></button>
            <button type="button" class="display-item preset" data-preset="front" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Front (-Y)</span><kbd class="display-kbd">3</kbd></button>
            <button type="button" class="display-item preset" data-preset="right" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Right (+X)</span><kbd class="display-kbd">4</kbd></button>
            <button type="button" class="display-item preset" data-preset="left" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Left (-X)</span><kbd class="display-kbd">5</kbd></button>
            <button type="button" class="display-item preset" data-preset="back" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Back (+Y)</span><kbd class="display-kbd">6</kbd></button>
            <button type="button" class="display-item preset" data-preset="bottom" role="menuitem"><span class="display-check">&#10003;</span><span class="display-label">Bottom (-Z)</span><kbd class="display-kbd">7</kbd></button>
            <div class="display-sep"></div>
            <button id="btn-view-ortho" type="button" class="display-item" role="menuitemcheckbox" aria-checked="false"><span class="display-check">&#10003;</span><span class="display-label">Orthographic</span><kbd class="display-kbd">P</kbd></button>
            <div class="display-sep"></div>
            <button id="btn-view-shortcuts" type="button" class="display-item" role="menuitem"><span class="display-check"></span><span class="display-label">Keyboard Shortcuts</span><kbd class="display-kbd">?</kbd></button>
          </div>
        </div>
        <button id="btn-fit" type="button" class="btn" title="Fit model to view (F / R)">Fit</button>
      </div>
      <div class="toolbar-sep"></div>
      <div class="toolbar-group">
        <div id="display-menu-wrap" class="dropdown-wrap">
          <button id="btn-display" type="button" class="btn toggle" aria-haspopup="true" aria-expanded="false" title="Display options: Grid (G), Axes (A), Edges (E), X-Ray (X)">Display <span id="display-xray-dot" class="status-dot hidden" aria-hidden="true"></span>&#9662;</button>
          <div id="display-popover" class="display-popover hidden" role="menu">
            <button id="btn-grid" type="button" class="display-item active" role="menuitemcheckbox" aria-checked="true">
              <span class="display-check">&#10003;</span>
              <span class="display-label">Grid</span>
              <kbd class="display-kbd">G</kbd>
            </button>
            <button id="btn-axes" type="button" class="display-item active" role="menuitemcheckbox" aria-checked="true">
              <span class="display-check">&#10003;</span>
              <span class="display-label">Axes</span>
              <kbd class="display-kbd">A</kbd>
            </button>
            <button id="btn-wireframe" type="button" class="display-item" role="menuitemcheckbox" aria-checked="false">
              <span class="display-check">&#10003;</span>
              <span class="display-label">Edges</span>
              <kbd class="display-kbd">E</kbd>
            </button>
            <div class="display-sep"></div>
            <button id="btn-xray" type="button" class="display-item" role="menuitemcheckbox" aria-checked="false">
              <span class="display-check">&#10003;</span>
              <span class="display-label">X-Ray</span>
              <kbd class="display-kbd">X</kbd>
            </button>
          </div>
        </div>
        <button id="btn-measure" type="button" class="btn toggle" title="2-Point Surface Measure (M)">&#128207; Measure</button>
        <button id="btn-pin" type="button" class="btn toggle" title="Click 3D surface to drop numbered annotation pins (#1–#8)">&#128205; Pin <span id="pin-count-badge" class="badge hidden">0</span></button>
        <button id="btn-diff" type="button" class="btn toggle hidden" title="Visual 3D diff against Git HEAD">&#9680; Diff HEAD</button>
      </div>
      <div class="toolbar-sep"></div>
      <div class="toolbar-group">
        <button id="btn-export-stl" type="button" class="btn hidden" title="Export STL to workspace named after the .scad file (OpenSCAD WASM)">&#8681; Export STL</button>
        <select id="export-select" class="select hidden" disabled title="File export is unavailable inside Antigravity sandboxed views">
          <option value="">Export...</option>
          <option value="stl">Export STL</option>
          <option value="off">Export OFF</option>
          <option value="3mf">Export 3MF</option>
          <option value="svg">Export SVG (2D)</option>
          <option value="png">Export PNG Snapshot</option>
        </select>
        <button id="btn-customizer" type="button" class="btn toggle">Params</button>
        <button id="btn-console" type="button" class="btn toggle">Console <span id="console-badge" class="badge hidden">0</span></button>
        <button id="btn-history" type="button" class="btn toggle" title="Toggle Design History drawer">History <span id="history-count-badge" class="badge hidden">0</span></button>
      </div>
    </header>

    <main id="workspace" class="workspace">
      <div id="viewport-container" class="viewport-container">
        <canvas id="canvas3d" tabindex="0" aria-label="OpenSCAD 3D CAD Viewport"></canvas>
        <div id="viewer2d" class="viewer2d hidden"></div>
        <div id="split-curtain" class="split-curtain hidden" role="separator" aria-orientation="vertical" aria-label="Split wipe divider" tabindex="0">
          <div id="split-curtain-line" class="split-curtain-line" aria-hidden="true"></div>
          <button id="split-curtain-knob" type="button" class="split-curtain-knob" title="Drag horizontally to compare Before vs After">&harr;</button>
        </div>
        <div id="split-label-left" class="split-side-label split-side-label-left hidden">BEFORE</div>
        <div id="split-label-right" class="split-side-label split-side-label-right hidden">AFTER</div>
        <svg id="pin-leader-svg" class="pin-leader-svg" aria-hidden="true"></svg>
        <div id="pin-overlay" class="pin-overlay"></div>
        <div id="pin-popover" class="pin-popover hidden">
          <div class="pin-popover-header">
            <span id="pin-popover-badge" class="pin-popover-badge">1</span>
            <span id="pin-popover-face" class="pin-popover-face"></span>
            <button id="btn-pin-coords-toggle" type="button" class="btn-mini pin-coords-toggle" title="Toggle exact 3D coordinates &amp; bounds">&#9432; coords</button>
            <button id="btn-pin-popover-close" type="button" class="btn-mini" title="Close">&times;</button>
          </div>
          <div id="pin-popover-telemetry" class="pin-popover-telemetry hidden">
            <div id="pin-popover-coords" class="pin-popover-coords"></div>
            <div id="pin-popover-bounds" class="pin-popover-bounds"></div>
          </div>
          <div id="pin-quick-chips" class="pin-quick-chips">
            <button type="button" class="pin-chip" data-template="Add M3 hole here">Hole</button>
            <button type="button" class="pin-chip" data-template="Add 2 mm fillet along this edge">Fillet</button>
            <button type="button" class="pin-chip" data-template="Widen this feature by 2 mm">Resize</button>
            <button type="button" class="pin-chip" data-template="Increase wall thickness here to 3 mm">Thicken</button>
            <button type="button" class="pin-chip" data-template="Add cutout here">Cutout</button>
          </div>
          <textarea id="pin-note-input" rows="2" class="param-input pin-note-input" placeholder="Describe edit at this point... (⌘/Ctrl+Enter to send)" maxlength="400"></textarea>
          <div class="pin-popover-actions">
            <button id="btn-pin-delete" type="button" class="btn-mini danger-text">Delete</button>
            <div class="pin-popover-actions-right">
              <button id="btn-pin-done" type="button" class="btn-mini">Keep</button>
              <button id="btn-pin-send" type="button" class="btn-mini primary hidden" title="Send annotated snapshot &amp; pins directly to the agent (⌘/Ctrl+Enter)">Send to Agent &#8629;</button>
            </div>
          </div>
        </div>
        <div id="measure-overlay" class="measure-overlay hidden" aria-hidden="true">
          <svg id="measure-reticle-svg" class="measure-reticle-svg" width="100%" height="100%"></svg>
          <canvas id="measure-loupe-canvas" class="measure-loupe-canvas hidden" width="148" height="148"></canvas>
          <div id="measure-hover-pill" class="measure-hover-pill hidden"></div>
        </div>
        <div id="measure-kept-overlay" class="measure-kept-overlay" aria-hidden="true"></div>
        <div id="hud-top-left-stack" class="hud-top-left-stack">
          <div id="hud-info" class="hud hud-top-left">
            <span id="hud-file" class="hud-title">OpenSCAD</span>
            <span id="hud-stats" class="hud-meta">Ready</span>
            <span id="hud-change-desc" class="hud-change-desc hidden"></span>
          </div>
          <div id="hud-checkout-pill" class="hud hud-checkout-pill hidden" role="status" aria-live="polite">
            <span class="history-checkout-spinner" aria-hidden="true"></span>
            <span id="hud-checkout-text" class="hud-checkout-text">Checking out revision&hellip;</span>
          </div>
          <div id="hud-measure" class="hud hud-measure hidden" role="region" aria-label="Precision CAD Measurement">
            <div class="meas-top-row">
              <div class="meas-seg" role="group" aria-label="Measure mode">
                <button id="btn-meas-mode-2pt" type="button" class="meas-chip active" data-meas-mode="2pt" title="2-Point Caliper &amp; Radius (W)">2-Pt</button>
                <button id="btn-meas-mode-wall" type="button" class="meas-chip" data-meas-mode="wall" title="1-Click Wall Thickness Probe (W)">Wall</button>
                <button id="btn-meas-mode-angle" type="button" class="meas-chip" data-meas-mode="angle" title="3-Point Vertex-Snapped Protractor (W)">Ang</button>
              </div>
              <button id="btn-meas-snap" type="button" class="meas-chip active" aria-pressed="true" title="Toggle CAD Snapping">Snap &#10003;</button>
              <button id="btn-meas-loupe" type="button" class="meas-chip" aria-pressed="false" title="Toggle Precision Loupe (L)">Loupe</button>
              <button id="btn-meas-unit" type="button" class="meas-chip" title="Toggle display unit (mm / in)">mm</button>
              <button id="btn-meas-copy" type="button" class="meas-chip hidden" title="Copy measurement readout">Copy</button>
              <button id="btn-meas-keep" type="button" class="meas-chip hidden" title="Keep active measurement (M1–M5, max 5)">Keep</button>
              <button id="btn-meas-options" type="button" class="meas-chip" aria-expanded="false" title="Measurement snap filters, line width &amp; loupe options">&#9881;</button>
              <button id="btn-measure-clear" type="button" class="btn-mini meas-close-btn" title="Clear measurement">&times;</button>
            </div>
            <div id="meas-axis-row" class="meas-axis-row">
              <div id="meas-axis-bar" class="meas-seg" role="group" aria-label="Axis lock (Tab on canvas)">
                <button type="button" class="meas-chip active" data-axis="free" title="Free distance (Tab on canvas)">Free</button>
                <button type="button" class="meas-chip meas-axis-x" data-axis="x" title="Lock to X axis">X</button>
                <button type="button" class="meas-chip meas-axis-y" data-axis="y" title="Lock to Y axis">Y</button>
                <button type="button" class="meas-chip meas-axis-z" data-axis="z" title="Lock to Z axis">Z</button>
              </div>
              <button id="btn-meas-delta" type="button" class="meas-chip active" aria-pressed="true" title="Toggle 3D RGB ΔX/ΔY/ΔZ projection legs">&Delta;</button>
            </div>
            <div id="meas-options-panel" class="meas-options-panel hidden">
              <div class="meas-opt-row">
                <span class="meas-opt-label">Snaps</span>
                <div class="meas-opt-chips" role="group" aria-label="Snap target filters">
                  <button type="button" class="meas-chip active" data-snap-filter="vertex" aria-pressed="true" title="Vertex corners">Vtx</button>
                  <button type="button" class="meas-chip active" data-snap-filter="midpoint" aria-pressed="true" title="Sharp edge midpoints">Mid</button>
                  <button type="button" class="meas-chip active" data-snap-filter="center" aria-pressed="true" title="Circle / hole centers">Cen</button>
                  <button type="button" class="meas-chip active" data-snap-filter="rim" aria-pressed="true" title="Circle borders (Radius)">Rim</button>
                  <button type="button" class="meas-chip active" data-snap-filter="faceCenter" aria-pressed="true" title="Surface geometric centers">Fac</button>
                </div>
              </div>
              <div class="meas-opt-row">
                <label class="meas-opt-label" for="meas-opt-lw">Line</label>
                <input id="meas-opt-lw" class="meas-opt-slider" type="range" min="1" max="5" step="0.5" value="2.5" />
                <span id="meas-opt-lw-val" class="meas-opt-val">2.5px</span>
                <div class="meas-opt-chips">
                  <button type="button" class="meas-chip" data-lw-preset="1.5">Thin</button>
                  <button type="button" class="meas-chip active" data-lw-preset="2.5">Med</button>
                  <button type="button" class="meas-chip" data-lw-preset="4">Bold</button>
                </div>
              </div>
              <div class="meas-opt-row">
                <label class="meas-opt-label" for="meas-opt-zoom">Zoom</label>
                <input id="meas-opt-zoom" class="meas-opt-slider" type="range" min="1.5" max="5" step="0.5" value="2.5" />
                <span id="meas-opt-zoom-val" class="meas-opt-val">2.5&times;</span>
              </div>
              <div class="meas-opt-row">
                <label class="meas-opt-label" for="meas-opt-prox">Boost</label>
                <input id="meas-opt-prox" class="meas-opt-slider" type="range" min="60" max="180" step="10" value="110" />
                <span id="meas-opt-prox-val" class="meas-opt-val">110px</span>
              </div>
              <div class="meas-opt-row">
                <label class="meas-opt-label" for="meas-opt-dots">Dots</label>
                <input id="meas-opt-dots" class="meas-opt-slider" type="range" min="0" max="85" step="5" value="50" />
                <span id="meas-opt-dots-val" class="meas-opt-val">50%</span>
              </div>
              <div class="meas-opt-row">
                <div class="meas-opt-chips">
                  <button id="btn-meas-face-reveal" type="button" class="meas-chip active" aria-pressed="true" title="Highlight hovered face and elevate its snap points">Face Reveal</button>
                  <button id="btn-meas-tether" type="button" class="meas-chip active" aria-pressed="true" title="Dashed tether from cursor to locked snap point">Tether</button>
                  <button id="btn-meas-angle-plane" type="button" class="meas-chip active" aria-pressed="true" title="Depth-tested 3D angle plane surface in Ang mode">Angle Plane</button>
                </div>
              </div>
            </div>
            <div class="meas-readout-row">
              <span id="measure-text" class="meas-primary">Click first point on mesh...</span>
            </div>
            <div id="measure-details" class="meas-details hidden"></div>
            <div id="meas-circle-spacing" class="meas-circle-spacing hidden" role="group" aria-label="Circle spacing mode">
              <button type="button" class="meas-chip active" data-cspace="center" title="Center-to-center distance">Ctr</button>
              <button type="button" class="meas-chip" data-cspace="min" title="Minimum edge-to-edge clearance">Min</button>
              <button type="button" class="meas-chip" data-cspace="max" title="Maximum outer span">Max</button>
            </div>
            <div id="meas-saved-wrap" class="meas-saved-wrap hidden">
              <div class="meas-saved-head">
                <button id="meas-saved-toggle" type="button" class="meas-saved-toggle" aria-expanded="false">Saved (0) &#9662;</button>
                <button id="btn-meas-saved-clear" type="button" class="meas-chip" title="Clear all saved measurements">Clear all</button>
              </div>
              <div id="meas-saved-list" class="meas-saved-list hidden"></div>
            </div>
          </div>
        </div>
        <div id="diff-mode-bar" class="hud diff-view-bar hidden" role="toolbar" aria-label="Diff view mode">
          <button id="btn-diff-view-split" type="button" class="btn-mini diff-view-btn active" data-diff-view="split" title="Live Split Wipe curtain: Before (A) on left vs Diff/After (B) on right">Split Wipe</button>
          <button id="btn-diff-view-csg" type="button" class="btn-mini diff-view-btn" data-diff-view="csg" title="Full 3-Way CSG / 2D Diff view">3-Way CSG</button>
          <button id="btn-diff-xray" type="button" class="btn-mini diff-xray-btn" title="Toggle X-Ray mode (X)">X-Ray: <span id="diff-xray-state">Off</span></button>
        </div>
        <div id="viewcube-widget" class="viewcube-widget" role="group" aria-label="3D Orientation ViewCube (26 regions)">
          <div id="vc-stage" class="vc-stage" title="Click any face, edge, or corner to snap · Drag to orbit">
            <svg id="vc-triad-svg" class="vc-triad-svg" viewBox="0 0 84 84" aria-hidden="true">
              <circle cx="42" cy="42" r="37" fill="none" stroke="var(--vc-ring-stroke)" stroke-width="1" stroke-dasharray="2.5 2.5" />
              <g id="vc-triad-axes"></g>
            </svg>
            <button id="vc-home-btn" type="button" class="vc-home-btn" title="Home Isometric + Fit (1 + F)" aria-label="Reset camera to Isometric Home and fit model">&#8962;</button>
            <div id="vc-roll-bar" class="vc-roll-bar" aria-label="90 degree pole roll controls">
              <button id="vc-roll-ccw" type="button" class="vc-roll-btn" title="Roll 90° Counter-Clockwise" aria-label="Roll 90 degrees counter-clockwise">&#8634;</button>
              <button id="vc-roll-cw" type="button" class="vc-roll-btn" title="Roll 90° Clockwise" aria-label="Roll 90 degrees clockwise">&#8635;</button>
            </div>
            <div class="vc-scene">
              <div id="vc-cube" class="vc-cube"></div>
            </div>
          </div>
          <div class="vc-footer">
            <button id="vc-caret-btn" type="button" class="vc-caret-btn" aria-haspopup="true" aria-expanded="false" title="ViewCube Menu: Projection (P), Fit (F), Reset Home, Shortcuts (?)">
              <span id="vc-proj-label">PERSP</span> &#9662;
            </button>
            <div id="vc-hover-readout" class="vc-hover-readout" aria-hidden="true"></div>
            <div id="vc-context-menu" class="vc-context-menu hidden" role="menu">
              <button id="vc-menu-proj" type="button" class="display-item" role="menuitemcheckbox" aria-checked="false"><span class="display-check">&#10003;</span><span class="display-label">Orthographic</span><kbd class="display-kbd">P</kbd></button>
              <button id="vc-menu-fit" type="button" class="display-item" role="menuitem"><span class="display-check"></span><span class="display-label">Fit to Model</span><kbd class="display-kbd">F</kbd></button>
              <button id="vc-menu-home" type="button" class="display-item" role="menuitem"><span class="display-check"></span><span class="display-label">Reset Home (Iso)</span><kbd class="display-kbd">1</kbd></button>
              <div class="display-sep"></div>
              <button id="vc-menu-shortcuts" type="button" class="display-item" role="menuitem"><span class="display-check"></span><span class="display-label">Keyboard Shortcuts</span><kbd class="display-kbd">?</kbd></button>
            </div>
          </div>
        </div>
        <div id="hud-diff" class="hud hud-bottom-left diff-bar hidden">
          <div id="timeline-layer-chips" class="timeline-layer-chips" role="group" aria-label="Diff layers">
            <button type="button" class="timeline-layer-chip active" data-layer="unchanged" aria-pressed="true" title="Toggle unchanged geometry"><span class="diff-swatch diff-swatch-unchanged"></span>Unchanged</button>
            <button type="button" class="timeline-layer-chip active" data-layer="added" aria-pressed="true" title="Toggle added geometry (green)"><span class="diff-swatch diff-swatch-added"></span>Added</button>
            <button type="button" class="timeline-layer-chip active" data-layer="removed" aria-pressed="true" title="Toggle removed geometry (red)"><span class="diff-swatch diff-swatch-removed"></span><span id="diff-ref-label">Removed</span></button>
          </div>
          <div id="split-right-wrap" class="split-right-wrap hidden">
            <span class="split-right-label">Right:</span>
            <button id="btn-split-right-toggle" type="button" class="btn-mini split-right-btn" title="Switch right side of Split Wipe between 3-Way CSG Diff and Clean After">CSG Diff</button>
          </div>
          <div id="diff-display-modes" class="diff-modes">
            <button id="btn-diff-overlay" class="btn-mini diff-mode-btn active" data-diff-mode="overlay">Diff</button>
            <button id="btn-diff-current" class="btn-mini diff-mode-btn" data-diff-mode="current">After</button>
            <button id="btn-diff-head" class="btn-mini diff-mode-btn" data-diff-mode="head">Before</button>
          </div>
          <button id="btn-diff-close" class="btn-mini" title="Exit diff mode">&times;</button>
        </div>
        <div id="hud-pins" class="hud hud-bottom-right hidden">
          <span id="pins-status-text">0 pins</span>
          <button id="btn-pins-clear" class="btn-mini" title="Clear all pins">Clear</button>
        </div>
        <div id="toast-pill" class="toast-pill" role="status" aria-live="polite"></div>
        <div id="shortcuts-modal" class="shortcuts-backdrop hidden" role="dialog" aria-modal="true" aria-label="CAD Keyboard Shortcuts">
          <div class="shortcuts-card">
            <div class="shortcuts-head">
              <span>CAD Viewport Keyboard Shortcuts</span>
              <button id="btn-shortcuts-close" type="button" class="btn-mini" title="Close (Esc)">&times;</button>
            </div>
            <div id="shortcuts-grid" class="shortcuts-grid"></div>
            <div class="sc-note">
              <strong>ViewCube (26 Regions):</strong> Click any face, beveled edge (45&deg;), or corner (iso octant) to glide while preserving zoom. Drag cube to orbit. Click <strong>&#8962;</strong> to reset Home &amp; fit. At Top/Bottom poles, use <strong>&#8634; / &#8635;</strong> for 90&deg; plan roll. Click any row above to trigger its action directly.<br />
              <strong>Esc Precedence:</strong> 1) Cancel Render &rarr; 2) Close Modals/Popovers &rarr; 3) Exit Pin Mode &rarr; 4) Exit Measure Mode.
            </div>
          </div>
        </div>
        <div id="spinner" class="spinner-overlay hidden">
          <div class="spinner"></div>
          <span id="spinner-text">Rendering with OpenSCAD WASM...</span>
          <button id="btn-cancel-render" class="btn hidden" title="Cancel active render (Esc)">Cancel</button>
        </div>
        <div id="empty-state" class="empty-state hidden">
          <div class="empty-card">
            <h3 id="empty-title">OpenSCAD Preview</h3>
            <p id="empty-message">Open a .scad file or invoke preview_openscad to view a 3D model.</p>
          </div>
        </div>
      </div>

      <aside id="customizer-drawer" class="side-drawer hidden">
        <div class="drawer-header">
          <span class="drawer-title-group">
            <span>Params</span>
            <span id="customizer-readonly-badge" class="customizer-readonly-badge hidden">Read-only</span>
          </span>
          <div class="drawer-actions">
            <button id="btn-customizer-reset" class="btn-mini">Reset</button>
            <button id="btn-customizer-save" class="btn-mini primary hidden">Save to file</button>
          </div>
        </div>
        <div id="customizer-readonly-banner" class="customizer-readonly-banner hidden">Viewing historical iteration — Customizer is read-only. Switch to latest iteration to edit parameters.</div>
        <div id="customizer-migration-banner" class="history-migration-banner hidden" role="status" aria-live="polite">
          <span class="history-migration-spinner" aria-hidden="true"></span>
          <span id="customizer-migration-text" class="history-migration-text">Converting history metadata in background&hellip;</span>
        </div>
        <div id="customizer-body" class="drawer-body"></div>
      </aside>

      <aside id="history-drawer" class="side-drawer history-drawer hidden" aria-label="Design history">
        <div class="drawer-header history-drawer-header">
          <div class="history-title-col">
            <div class="history-title-row">
              <span>Design History</span>
              <span id="history-entrypoint-tag" class="history-entrypoint-tag hidden">Loaded</span>
            </div>
            <div class="history-subtitle">Drag A/B slider or click a version</div>
          </div>
          <div class="drawer-actions">
            <button id="btn-history-step-older" type="button" class="btn-mini history-step-btn" title="Step to older version (↓)">&#8595;</button>
            <button id="btn-history-step-newer" type="button" class="btn-mini history-step-btn" title="Step to newer version (↑)">&#8593;</button>
            <button id="btn-history-close" type="button" class="btn-mini" title="Close Design History">&times;</button>
          </div>
        </div>
        <div class="history-controls-strip">
          <div id="history-compare-readout" class="history-readout hidden">
            <span class="history-pill history-pill-from">A: <span id="history-readout-from">v1</span></span>
            <span class="history-arrow">&rarr;</span>
            <span class="history-pill history-pill-to">B: <span id="history-readout-to">v2</span></span>
          </div>
          <div id="history-single-readout" class="history-readout">
            <span class="history-pill history-pill-single">Viewing: <span id="timeline-range-badge">v1</span></span>
          </div>
          <div class="history-strip-actions">
            <button id="timeline-follow-pill" type="button" class="btn-mini timeline-follow-pill hidden" title="Jump to newest iteration">New &rarr;</button>
            <button id="btn-timeline-compare-toggle" type="button" class="btn-mini history-compare-btn" title="Toggle between Compare A → B and Single View">Compare A &rarr; B</button>
          </div>
        </div>
        <div id="history-migration-banner" class="history-migration-banner hidden" role="status" aria-live="polite">
          <span class="history-migration-spinner" aria-hidden="true"></span>
          <span id="history-migration-text" class="history-migration-text">Converting history metadata in background&hellip;</span>
        </div>
        <div id="history-checkout-banner" class="history-checkout-banner hidden" role="status" aria-live="polite">
          <span class="history-checkout-spinner" aria-hidden="true"></span>
          <span id="history-checkout-text" class="history-checkout-text">Checking out version and dependencies&hellip;</span>
        </div>
        <div id="history-diff-notes" class="history-diff-notes hidden" aria-live="polite"></div>
        <div id="timeline-track-scroll" class="drawer-body history-scroll">
          <div id="timeline-empty" class="history-empty hidden">
            <p class="muted">No tracked versions yet. Render or ask the agent to iterate on this model to build history.</p>
          </div>
          <div id="timeline-track" class="vertical-timeline-grid">
            <div id="vslider-rail-col" class="vslider-rail-col">
              <div id="vslider-rail-bg" class="timeline-rail" aria-hidden="true"></div>
              <div id="timeline-range-bar" class="timeline-range-bar" aria-hidden="true"></div>
              <div id="vslider-nodes" class="vslider-nodes" aria-hidden="true"></div>
              <button id="timeline-thumb-to" type="button" class="timeline-thumb" data-thumb="to" role="slider" aria-orientation="vertical" aria-label="Target (After) iteration handle (B)" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">B</button>
              <button id="timeline-thumb-from" type="button" class="timeline-thumb" data-thumb="from" role="slider" aria-orientation="vertical" aria-label="Base (Before) iteration handle (A)" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">A</button>
            </div>
            <div id="timeline-ticks" class="timeline-ticks"></div>
          </div>
        </div>
        <div class="history-drawer-footer">
          <span id="history-footer-hint" class="history-footer-hint">Click a version or toggle Compare</span>
          <div class="history-footer-actions">
            <button id="btn-timeline-restore" type="button" class="btn-mini timeline-restore-btn hidden" title="Restore .scad file to selected historical iteration">Restore</button>
            <button id="btn-timeline-clear" type="button" class="btn-mini timeline-clear-btn hidden" title="Clear inline iteration history">Clear</button>
          </div>
        </div>
      </aside>
    </main>

    <section id="console-drawer" class="console-drawer hidden">
      <div class="drawer-header">
        <span>OpenSCAD Console</span>
        <div class="drawer-actions">
          <button id="btn-console-clear" class="btn-mini">Clear</button>
          <button id="btn-console-close" class="btn-mini">&times;</button>
        </div>
      </div>
      <div id="console-body" class="console-body"></div>
    </section>
  </div>
  <!--OPENSCAD_PRELOAD-->
  <script>${safeViewerJs}</script>
</body>
</html>`;

  writeFileSync(join(SCRIPTS_DIR, 'viewer.html'), viewerHtml);

  // Copy OpenSCAD WASM assets into antigravity-plugin/wasm/ with explicit ESM package.json
  const wasmSrcDir = join(ROOT, 'dist', 'wasm');
  if (existsSync(join(wasmSrcDir, 'openscad.js')) && existsSync(join(wasmSrcDir, 'openscad.wasm'))) {
    mkdirSync(WASM_DST, { recursive: true });
    copyFileSync(join(wasmSrcDir, 'openscad.js'), join(WASM_DST, 'openscad.js'));
    copyFileSync(join(wasmSrcDir, 'openscad.wasm'), join(WASM_DST, 'openscad.wasm'));
    writeFileSync(join(WASM_DST, 'package.json'), '{"type":"module"}\n');
    console.log('[build-plugin] Copied dist/wasm/* -> antigravity-plugin/wasm/');
  }

  // Bundle lightweight DejaVu TTF fonts so OpenSCAD text() works out of the box in WASM
  const fontsDst = join(PLUGIN_DIR, 'fonts');
  const systemFontCandidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  ];
  let copiedFonts = 0;
  for (const fontSrc of systemFontCandidates) {
    if (existsSync(fontSrc)) {
      mkdirSync(fontsDst, { recursive: true });
      const base = fontSrc.slice(fontSrc.lastIndexOf('/') + 1);
      copyFileSync(fontSrc, join(fontsDst, base));
      copiedFonts++;
    }
  }
  if (copiedFonts > 0) {
    console.log(`[build-plugin] Bundled ${copiedFonts} DejaVu TTF fonts -> antigravity-plugin/fonts/`);
  }

  const htmlKb = (Buffer.byteLength(viewerHtml, 'utf8') / 1024).toFixed(1);
  console.log(
    `[build-plugin] Built antigravity-plugin/scripts/mcp-server.mjs, wasm-worker.mjs, and viewer.html (${htmlKb} KB)`
  );
}

buildBundles().catch((err) => {
  console.error('[build-plugin] Error:', err);
  process.exit(1);
});
