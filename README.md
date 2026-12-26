<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 3D Preview for Google Antigravity

A **Google Antigravity Plugin + MCP App** (`openscad-preview`) for rendering, inspecting, diffing, and customizing `.scad` models directly inside Google Antigravity (App and CLI), powered by the official **OpenSCAD 2026.11-RC1 WebAssembly** build (`OpenSCAD-2026.11-RC1-WebAssembly-web.zip`) with the **Manifold** geometry backend.

## Features

- **Custom `.scad` File Viewer (`file` entrypoint)**: Opening any `.scad` file in Antigravity launches the interactive Z-up WebGL2 3D / 2D SVG viewer automatically and hydrates any persisted Design History for that model into the right-side **History** drawer.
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
  - **Zero-Reset Camera**: preserves your orbit angle across iterative renders and only auto-reframes (preserving orientation) when geometry shifts or scales by more than `2.5×`.
  - **2-Point Measurement Tool**: click two points on the 3D mesh to measure exact Euclidean distance and `ΔX / ΔY / ΔZ` in mm.
  - **WebGL2 X-Ray Fresnel Mode (`X`) & Theme-Adaptive Edges (`E`)**: inspect internal cavities, pockets, and wall thicknesses in both Dark and Light Antigravity themes.
- **Right-Side Design History Drawer, Vertical Slider & Live 3D Split Wipe Diff**:
  - Automatically tracks up to **50 design iterations per model** (persisted across restarts under `${PLUGIN_DATA}/iterations` with a 100 MiB FIFO cache and transparent WASM re-render on eviction), including failed/syntax-error renders and an optional Git `HEAD` baseline entry — accessible from the toolbar **`History (N)`** toggle on both `preview_openscad` and direct `.scad` file opens (`view_scad_file`).
  - **Vertical Non-Overlapping Dual-Thumb Slider & Revision Descriptions**: newest-first version cards show trigger (`LLM` / `Manual` / `Saved` / `Git`), relative timestamps, concise ≤200-char change descriptions (explicit `changeDescription`, Git commit subject, or automatic parameter/code delta fallback), triangle deltas, and pin counts — with a full **Revision Notes** card right below the `A → B` Diff readout and a viewport Diff HUD summary. Click any card or use **`↑` / `↓`** to inspect a single version, or switch to **Compare A → B** to drag strictly separated **`A`** (red, older) and **`B`** (green, newer) handles along the left rail. Instant `0 ms` 2-mesh overlay while dragging upgrades on release to an exact parallel **3-way Manifold CSG diff** (`unchanged` neutral slate, `added` green, `removed` ghost red — plus 2D SVG boolean diff and exact triangle-set surface diff fallback).
  - **Live 3D & 2D Split Wipe Curtain (`gl.SCISSOR_TEST`)**: drag the vertical **`↔`** wipe curtain right across the live rotatable 3D viewport (or 2D SVG canvas) to compare **Before (`A`)** on the left against either **3-Way CSG Diff** or **Clean After (`B`)** on the right, or switch to full **3-Way CSG** view with toggleable **Unchanged / Added / Removed** layer chips.
  - **Semantic X-Ray Diff (`X`)**: combine X-Ray Fresnel with Split Wipe or 3-Way CSG Diff to inspect glowing green additions and glowing red removals (such as internal cavities or drilled bores) inside a faint neutral glass core.
  - **Smart Follow & 1-Click Restore**: automatically follows new LLM iterations (or slides active diffs forward, or notifies with a clickable `New vN →` pill when browsing older history), offers 1-click `Restore vK` (with disk-drift protection on workspace models and direct write-back on opened `.scad` files), and marks historical Customizer panels read-only until you return to latest.
  - **Visual 3D Git Diff (`diff_openscad`)**: compare any tracked `.scad` file against `HEAD` (or any Git ref such as `HEAD~1` or `main`), or compare inline `beforeCode`/`afterCode` snippets using the same Split Wipe + 3-way CSG + X-Ray Diff engine.
- **3D Spatial "Pin-to-Prompt" Visual Annotations (Current, Historical & Diff Surfaces)**:
  - Drop numbered 3D pinpoints anywhere on the current model, on any historical iteration `vK`, or directly on `added` / `removed` / `unchanged` diff surfaces (including interior cavities in X-Ray mode).
  - Click **Send to Agent** to dispatch a clean annotated snapshot + concise pin list (`#1 [v2]`, `#2 [v2→v5, removed]`) in chat while silently attaching full coordinate metadata and compact unified `.scad` diffs in hidden model context.
- **OpenSCAD Customizer Panel**: Automatically parses top-level parameter assignments (`/* [Section] */`, `// [min:step:max]`, enums, booleans, strings, vectors) into interactive controls, previews live via `-D` overrides, and supports saving values back to local `.scad` files.
- **Console Drawer & Agent Skill**:
  - Collapsible console drawer showing `ECHO`, `WARNING`, and `ERROR` logs from OpenSCAD.
  - Includes the `/openscad-preview` agent skill guiding parametric authoring, geometry validation, iteration timelines, and 3D diff workflows.

## Installation

### From a GitHub Release

Download and extract the `openscad-preview-antigravity-plugin-<version>.tar.gz` archive from [GitHub Releases](https://github.com/hugojacob/agy-openscad-extension/releases), then install it with the Antigravity CLI:

```bash
tar -xzf openscad-preview-antigravity-plugin-1.10.0.tar.gz
agy plugin validate --strict ./openscad-preview-antigravity-plugin-1.10.0
agy plugin install ./openscad-preview-antigravity-plugin-1.10.0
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
