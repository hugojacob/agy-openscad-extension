<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 3D Preview for Google Antigravity

Visualize, inspect, customize, and export `.scad` models directly inside Google Antigravity (App and CLI) using OpenSCAD 2026.11 WebAssembly with the Manifold geometry backend.

## Included Components

- **Custom `.scad` File Viewer (`file` entrypoint)**: Opening any `.scad` file in Antigravity launches the interactive Z-up WebGL2 3D / 2D SVG viewer with orbit/pan/zoom, camera presets, mm grid & axes, wireframe overlay, 2-point distance measurement, and Customizer controls (with save-back support on local files).
- **Side Panel Preview (`aux_pane` entrypoint)**: Agents can call `preview_openscad` to render any OpenSCAD snippet or workspace file, displaying the live 3D model beside your conversation while returning bounding-box dimensions, triangle counts, and warnings/errors as plain text for CLI compatibility.
- **Skill (`/openscad-preview`)**: Teaches the agent how to author, validate, and preview parametric OpenSCAD models cleanly.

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
