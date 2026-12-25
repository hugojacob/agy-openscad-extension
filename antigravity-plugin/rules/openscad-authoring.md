---
trigger: glob
globs: "*.scad, **/*.scad"
description: "OpenSCAD 2026.11 WASM (Manifold) authoring guardrails, preview verification, and WASM-first export workflow."
---

<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# OpenSCAD 2026.11 WASM (Manifold) Authoring Rules

Apply these guardrails whenever creating, editing, or exporting `.scad` files:

1. **Mandatory View Modes (`print_plate`, `assembled`, `exploded`)**:
   - Always expose a top-level `/* [View] */` Customizer selector so every model has a ready-to-slice **`print_plate`** view, and any multi-part or mechanical design also provides **`assembled`** and **`exploded`** views (plus individual part options when helpful):
     ```openscad
     /* [View] */
     view = "print_plate"; // [print_plate:Print Plate, assembled:Assembled, exploded:Exploded]
     explode_distance = 15; // [0:1:60]
     ```
   - **`print_plate` (always required)**: Orient every printable part flat on its intended build-plate face at `z = 0`, spaced apart in XY (`5–10 mm` gap) with zero overlaps and minimal support needs.
   - **`assembled` & `exploded` (whenever applicable)**: `assembled` positions parts in their working mating state to inspect clearances and interference; `exploded` separates parts along their assembly axes by `explode_distance` to reveal assembly order and internal features.
2. **Per-Part `color()` in Assemblies**: The viewer preserves per-face `color()` from OFF exports. Assign distinct, high-contrast `color()` values to separate parts (and optional non-printed reference hardware) in `assembled` and `exploded` views so mating interfaces read clearly.
3. **Explicit Parametric Clearances & Tolerances**: Never hardcode zero-gap fits for 3D-printed mating parts. Expose tunable clearances under `/* [Tolerances] */` with sensible FDM defaults (0.4 mm nozzle, per side): snug/friction `0.15 mm`, sliding `0.25 mm`, loose/hinge/bolt clearance `0.35–0.4 mm`.
4. **Design for Additive Manufacturing (DFAM)**:
   - Keep overhangs ≤ 45°; use 45° teardrop profiles for horizontal holes and sacrificial bridge layers for recessed counterbores.
   - Add a `0.4–0.6 mm` 45° bottom-edge chamfer on mating bases to mitigate elephant's foot; avoid steep underside fillets that create unsupported tangents; add small internal fillets or ribs at load-bearing corners.
   - Size structural walls as multiples of nozzle width (`≥ 1.2–1.6 mm` for a 0.4 mm nozzle).
5. **Customizer Hygiene (`/* [Hidden] */`) & `assert()` Guards**:
   - Declare user-tunable parameters at the top of the file using `/* [Section] */` headers, single-line `//` descriptions above parameters, and trailing `// [min:step:max]` or `// [val:Label, ...]` hints so the Customizer drawer exposes controls automatically.
   - Place derived constants, `eps`, `$fa`/`$fs`, and internal layout helpers **below `/* [Hidden] */`** so the Customizer stays uncluttered.
   - Validate geometric invariants with `assert()` (for example, `assert(wall >= 0.8, "wall must be >= 0.8 mm");`) so invalid parameter combinations fail loudly in the preview console.
6. **Modular Part Architecture**: Encapsulate each physical part in its own named `module` (grounded at local `z = 0`), driven by a single top-level view dispatcher (`if (view == "print_plate") ...`). Avoid scattered top-level geometry so parts remain easy to inspect, diff, and reuse via `use <>`.
7. **Adaptive Tessellation (`$fa` / `$fs`) Over Global `$fn`**: Prefer adaptive curve resolution (`$fa = 6; $fs = 0.4;`) over a large global `$fn` so small holes stay lightweight while large arcs stay smooth. Reserve local `$fn` for intentional polygons (such as `$fn = 6` for hex nut traps).
8. **2D-First Profiles & Fast Manifold CSG**: Build rounded/chamfered profiles in 2D (`polygon()`, `offset(r=...)`, `offset(delta=..., chamfer=true)`) and extrude with `linear_extrude()` / `rotate_extrude()` instead of expensive 3D `minkowski()`, keeping WASM Manifold renders fast and triangle counts low.
9. **Manifold CSG Hygiene**: Avoid coplanar faces and zero-thickness overlaps in `difference()`, `union()`, and `intersection()`. Define a small overlap epsilon (for example, `eps = 0.01;` below `/* [Hidden] */`) and extend cutouts past mating faces by `eps` on both sides so Manifold stays watertight with zero z-fighting.
10. **Bundled Fonts for `text()`**: The plugin's WebAssembly runtime bundles **DejaVu Sans**, **DejaVu Sans Bold**, **DejaVu Serif**, and **DejaVu Sans Mono** (host macOS/Windows/Linux system fonts are not mounted in WASM). Specify `font = "DejaVu Sans"` (or `"DejaVu Sans:style=Bold"` / `"DejaVu Sans Mono"`) when calling `text()` so glyphs render identically in WASM and desktop OpenSCAD.
11. **WASM Feature Boundaries**: Experimental `--enable` features (such as `roof()` or `textmetrics()`) and headless CLI PNG/PDF export are unavailable in the WASM runtime. Stick to standard OpenSCAD 2026.11 primitives and Manifold-compatible geometry.
12. **Visual Verification Workflow**:
    - After editing a `.scad` file, call `preview_openscad` with `filePath` and a concise `changeDescription` (200 chars max) to verify bounding-box dimensions (`X × Y × Z` mm), triangle count, and compiler warnings/errors.
    - When modifying a Git-tracked `.scad` file, call `diff_openscad` to visually verify added (green), removed (ghost red), and unchanged geometry against `HEAD`.
13. **WASM-First Model Export (`export_openscad` + `export-wasm.ts` fallback)**:
    - Whenever the user asks to export a `.scad` model (to `stl` / `binstl`, `asciistl`, `3mf`, `obj`, `off`, `svg`, `dxf`, or `csg`), immediately call the `export_openscad` MCP tool to export via the plugin's bundled OpenSCAD WebAssembly engine right away (default filenames include the Design History version and active `view` name when present: `<stem>_v<N>[_<view>].<ext>`, e.g. `file.scad` → `file_v1_print_plate.stl`, automatically appending `_YYYYMMDD_hhmmss` if the destination file already exists unless `overwrite: true` is passed).
    - If exporting inside the Antigravity MCP sandbox is disallowed or blocked, run the plugin's bundled standalone TypeScript script `skills/openscad-preview/scripts/export-wasm.ts` directly with `node` (`node "<plugin_root>/skills/openscad-preview/scripts/export-wasm.ts" "<input.scad>" --format stl`), which executes the exact same bundled OpenSCAD WASM binary with zero extra dependencies.
    - **Never** check for, search for, install, or invoke a local `openscad` CLI binary unless the user **explicitly asks** to use a local installation of OpenSCAD.


