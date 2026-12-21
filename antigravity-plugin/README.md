<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 3D Preview for Google Antigravity

Visualize, inspect, customize, and export `.scad` models directly inside Google Antigravity (App and CLI) using OpenSCAD 2026.11 WebAssembly with the Manifold geometry backend.

## Included Components

- **Custom `.scad` File Viewer (`file` entrypoint)**: Opening any `.scad` file in Antigravity launches the interactive Z-up WebGL2 3D / 2D SVG viewer with orbit/pan/zoom, X-Ray Fresnel mode (`X`), camera presets, mm grid & axes, wireframe/edges overlay, 2-point distance measurement, automatic **Design History** hydration for previously iterated models, and Customizer controls (with save-back support on local files).
- **Side Panel Preview, Design History Drawer & Live Split Wipe / 3-Way CSG Diff (`aux_pane` entrypoint)**: Agents call `preview_openscad` and `diff_openscad` to render and visually diff `.scad` models beside your conversation. Browse up to 50 persisted design iterations in the right-side **History** drawer with a vertical non-overlapping dual-thumb range slider (`A` red / `B` green), drag the live **Split Wipe** curtain across the rotatable 3D viewport (or view full 3-Way CSG / X-Ray Diff), restore older versions with drift protection, and drop 3D spatial pinpoints on current, historical, or diff surfaces to send targeted feedback straight back to your agent.
- **Skill (`/openscad-preview`)**: Teaches the agent how to author, validate, iterate, and visually diff parametric OpenSCAD models cleanly.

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
