<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 3D Preview for Google Antigravity

A **Google Antigravity Plugin + MCP App** (`openscad-preview`) for rendering, inspecting, diffing, and customizing `.scad` models directly inside Google Antigravity (App and CLI), powered by the official **OpenSCAD 2026.11-RC1 WebAssembly** build (`OpenSCAD-2026.11-RC1-WebAssembly-web.zip`) with the **Manifold** geometry backend.

## Features

- **Custom `.scad` File Viewer (`file` entrypoint)**: Opening any `.scad` file in Antigravity launches the interactive Z-up WebGL2 3D / 2D SVG viewer automatically.
- **Side-Panel Live Preview (`aux_pane` entrypoint)**: Agents call `preview_openscad` to render any workspace `.scad` file or inline OpenSCAD snippet beside your conversation while returning bounding-box dimensions, triangle counts, and warnings/errors as plain text.
- **Standalone HTML Fallback for CLI Clients**: In non-UI clients such as Antigravity CLI (`agy`) or Remote Control, `preview_openscad` and `diff_openscad` automatically write a self-contained interactive WebGL2 HTML preview file (or write to a caller-specified `outputHtmlPath`).
- **3D Color + Automatic 2D Fallback + Bundled Fonts**:
  - Renders 3D models via `--backend=manifold --export-format=off`, preserving per-face `color()` calls from OpenSCAD (optional `cgal` backend supported).
  - Automatically falls back to an interactive 2D SVG pan/zoom viewer when the top-level object is 2D.
  - Bundles DejaVu TTF fonts (`DejaVuSans`, `DejaVuSans-Bold`, `DejaVuSerif`, `DejaVuSansMono`) so `text()` works out of the box in WASM.
- **Recursive Workspace Dependencies**: Automatically resolves and mounts local workspace files referenced by `include <...>`, `use <...>`, `import("...")`, and `surface("...")` into OpenSCAD's virtual filesystem.
- **Interactive 3D CAD Viewport (Zero-Dependency WebGL2, Z-up)**:
  - Smooth orbit, pan, and zoom; camera presets (`Iso`, `Top`, `Bottom`, `Front`, `Back`, `Left`, `Right`), `Fit`, and `Perspective / Orthographic` toggle.
  - Adaptive millimeter ground grid, RGB XYZ axes, wireframe/edges overlay, and Antigravity theme-aware colors.
  - **Model Info HUD**: bounding box dimensions (`X × Y × Z` mm), triangle count, and render duration.
  - **2-Point Measurement Tool**: click two points on the 3D mesh to measure exact Euclidean distance and `ΔX / ΔY / ΔZ` in mm.
- **Visual 3D Git Diff Overlay**:
  - Compare a working-tree `.scad` file against `HEAD` (or any Git ref such as `HEAD~1` or `main`), or compare before/after inline snippets via `diff_openscad` or the **Diff HEAD** button.
  - Renders the working/after model in green overlaid with the before/`HEAD` model in translucent red, with interactive **Overlay / After / Before** view toggles and bounding-box/triangle deltas.
- **OpenSCAD Customizer Panel**: Automatically parses top-level parameter assignments (`/* [Section] */`, `// [min:step:max]`, enums, booleans, strings, vectors) into interactive controls, previews live via `-D` overrides, and supports saving values back to local `.scad` files.
- **Console Drawer & Agent Skill**:
  - Collapsible console drawer showing `ECHO`, `WARNING`, and `ERROR` logs from OpenSCAD.
  - Includes the `/openscad-preview` agent skill guiding parametric authoring, geometry validation, and 3D diff workflows.

## Installation

### From a GitHub Release

Download and extract the `openscad-preview-antigravity-plugin-<version>.tar.gz` archive from [GitHub Releases](https://github.com/hugojacob/agy-openscad-extension/releases), then install it with the Antigravity CLI:

```bash
tar -xzf openscad-preview-antigravity-plugin-1.3.0.tar.gz
agy plugin validate --strict ./openscad-preview-antigravity-plugin-1.3.0
agy plugin install ./openscad-preview-antigravity-plugin-1.3.0
agy plugin list
```

### From Source

```bash
# 1. Install dev dependencies (esbuild, typescript, @types/node)
npm install

# 2. Download & extract OpenSCAD-2026.11-RC1-WebAssembly-web.zip into dist/wasm/
npm run fetch-wasm

# 3. Build the Antigravity plugin & MCP App into antigravity-plugin/
npm run build:plugin

# 4. Validate and install locally
agy plugin validate --strict ./antigravity-plugin
agy plugin install ./antigravity-plugin
```

> **Note:** On Debian/Ubuntu Linux, install `fonts-dejavu-core` (`sudo apt-get install -y fonts-dejavu-core`) before running `npm run build:plugin` so DejaVu TTF fonts are bundled into `antigravity-plugin/fonts/` for OpenSCAD `text()`.

You can override the OpenSCAD WebAssembly archive URL via `OPENSCAD_WASM_URL`:

```bash
OPENSCAD_WASM_URL="https://files.openscad.org/rc/OpenSCAD-2026.11-RC1-WebAssembly-web.zip" npm run fetch-wasm
```

## MCP Tools

The bundled MCP server (`antigravity-plugin/scripts/mcp-server.mjs`) exposes the following tools over stdio JSON-RPC 2.0 (`io.modelcontextprotocol/ui`):

| Tool | Entrypoint / Visibility | Description |
| --- | --- | --- |
| `preview_openscad` | `aux_pane` (model + app) | Render a workspace `filePath` or inline `code` snippet with optional `backend` (`manifold` \| `cgal`), `overrides`, `displayName`, and `outputHtmlPath`. Opens the interactive viewer in Antigravity and returns plain-text bounding box, triangle count, and diagnostics. |
| `diff_openscad` | `aux_pane` (model + app) | Render a visual 3D geometry diff comparing a tracked `filePath` against a Git `ref` (default `HEAD`) or comparing inline `beforeCode` / `afterCode` snippets. |
| `view_scad_file` | `file` (`.scad`, app-only) | Custom Antigravity file viewer automatically invoked when opening `.scad` files. |
| `render_scad` | app-only | Helper tool used by the interactive MCP App viewer to re-render with updated Customizer overrides, resolve deferred large meshes, or re-run renders. |

## Development & Testing

```bash
# Type-check all TypeScript sources and tests
npm run typecheck

# Fetch OpenSCAD WASM (cached in dist/wasm/) and build antigravity-plugin/
npm run build:all

# Build only the plugin (uses cached dist/wasm/ offline if already fetched)
npm run build

# Run unit & live WASM MCP App integration tests
npm test
```

### Project Layout

- `antigravity-plugin/` — Antigravity plugin manifest (`plugin.json`), MCP config (`mcp_config.json`), logo, `/openscad-preview` skill (`skills/openscad-preview/SKILL.md`), and built artifacts (`scripts/`, `wasm/`, `fonts/`).
- `src/mcp-app/` — MCP server (`server.ts`) and MCP App interactive viewer controller (`viewer.ts`).
- `src/webview/` — Shared WebGL2 3D CAD renderer (`renderer3d.ts`), 2D SVG pan/zoom viewer (`viewer2d.ts`), and theme-aware stylesheet (`styles.css`).
- `src/shared/` — Shared OFF mesh parser, OpenSCAD Customizer/dependency/log parser, 3D math/camera/raycasting, geometry diff utilities, and protocol types.
- `scripts/` — WASM fetcher (`fetch-wasm.mjs`) and plugin bundler (`build-plugin.mjs`).
- `test/` — Unit and live OpenSCAD WASM + MCP server integration test suite (`node --test`).

## License

Licensed under the [MIT License](LICENSE). Copyright (c) 2026 Hugo Drumond Jacob.
