<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 3D Preview for Google Antigravity

Visualize, inspect, customize, and visually diff `.scad` models directly inside Google Antigravity (App and CLI) using OpenSCAD 2026.11 WebAssembly with the Manifold geometry backend — cross-platform across macOS, Linux, and Windows (automatically using Antigravity Desktop's bundled Node.js runtime when no system Node.js is installed).

## Included Components

- **Custom `.scad` File Viewer (`file` entrypoint)**: Opening any `.scad` file in Antigravity launches the interactive Z-up WebGL2 3D / 2D SVG viewer with orbit/pan/zoom, X-Ray Fresnel mode (`X`), camera presets, mm grid & axes, wireframe/edges overlay, 2-point distance measurement, automatic **Design History** hydration for previously iterated models, and Customizer controls (with save-back support on local files).
- **Side Panel Preview, Design History Drawer & Live Split Wipe / 3-Way CSG Diff (`aux_pane` entrypoints)**: Agents call `preview_openscad` (**OpenSCAD Preview**) and `diff_openscad` (**OpenSCAD 3D Diff**) to render and visually diff `.scad` models beside your conversation. Browse up to 50 persisted design iterations in the right-side **History** drawer with a vertical non-overlapping dual-thumb range slider (`A` red / `B` green), drag the live **Split Wipe** curtain across the rotatable 3D viewport (or view full 3-Way CSG / X-Ray Diff), restore older versions with drift protection, and drop 3D spatial pinpoints on current, historical, or diff surfaces to send targeted feedback straight back to your agent.
- **Direct OpenSCAD WASM Export (`export_openscad`)**: Agents export `.scad` models directly to binary/ASCII STL, 3MF (with units, color mode, and metadata), OBJ, OFF, SVG, DXF, or CSG using the bundled OpenSCAD 2026.11 WebAssembly runtime right away — no local OpenSCAD installation required (unless you explicitly ask to use one).
- **Skill (`/openscad-preview`)**: Teaches the agent how to author, validate, iterate, visually diff, and export parametric OpenSCAD models cleanly using the bundled WASM runtime.
- **Authoring Rule (`rules/openscad-authoring.md`)**: Automatically activates on `*.scad` files with OpenSCAD 2026.11 WASM (Manifold) guardrails (epsilon overlap, bundled DejaVu fonts, Customizer syntax, preview/diff verification, and WASM-first export).

## Setup & Installation

```bash
# 1. Build the plugin and fetch OpenSCAD WASM
npm run build:plugin

# 2. Validate with Antigravity CLI
agy plugin validate --strict ./antigravity-plugin

# 3. Install locally
agy plugin install ./antigravity-plugin
agy plugin list
```

## License

Licensed under the [MIT License](LICENSE). Copyright (c) 2026 Hugo Drumond Jacob.
