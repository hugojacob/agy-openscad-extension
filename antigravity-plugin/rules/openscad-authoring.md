---
trigger: glob
globs: "*.scad, **/*.scad"
description: "OpenSCAD 2026.11 WASM (Manifold) authoring guardrails and preview verification workflow."
---

<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 2026.11 WASM (Manifold) Authoring Rules

Apply these guardrails whenever creating or editing `.scad` files:

1. **Manifold CSG Hygiene**: Avoid coplanar faces and zero-thickness overlaps in `difference()`, `union()`, and `intersection()`. Define a small overlap epsilon (for example, `eps = 0.01;`) and extend cutouts past mating faces by `eps` on both sides so Manifold stays watertight with zero z-fighting.
2. **Bundled Fonts for `text()`**: The plugin's WebAssembly runtime bundles **DejaVu Sans**, **DejaVu Sans Bold**, **DejaVu Serif**, and **DejaVu Sans Mono** (host macOS/Windows/Linux system fonts are not mounted in WASM). Specify `font = "DejaVu Sans"` (or `"DejaVu Sans:style=Bold"` / `"DejaVu Sans Mono"`) when calling `text()` so glyphs render identically in WASM and desktop OpenSCAD.
3. **WASM Feature Boundaries**: Experimental `--enable` features (such as `roof()` or `textmetrics()`) and headless CLI PNG/PDF export are unavailable in the WASM runtime. Stick to standard OpenSCAD 2026.11 primitives and Manifold-compatible geometry.
4. **Customizer Parameters at File Top**: Declare user-tunable parameters at the top of the file using standard OpenSCAD Customizer annotations (`/* [Section] */` headers and trailing `// [min:step:max]` or `// [opt1, opt2]` comments) so the preview Customizer drawer exposes controls automatically.
5. **Visual Verification Workflow**:
   - After editing a `.scad` file, call `preview_openscad` with `filePath` and a concise `changeDescription` (200 chars max) to verify bounding-box dimensions (`X × Y × Z` mm), triangle count, and compiler warnings/errors.
   - When modifying a Git-tracked `.scad` file, call `diff_openscad` to visually verify added (green), removed (ghost red), and unchanged geometry against `HEAD`.
