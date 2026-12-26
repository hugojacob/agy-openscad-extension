---
name: openscad-preview
description: >-
  Render, inspect, preview, diff, and export OpenSCAD (.scad) 3D and 2D models
  directly in Antigravity using OpenSCAD WebAssembly. Use when the user asks to
  preview a .scad file, export a model to STL/3MF/OBJ/OFF/SVG/DXF/CSG, check
  model dimensions or geometry warnings, tweak Customizer parameters, or create
  a new parametric OpenSCAD design.
---

<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

## Instructions

1. **Export with OpenSCAD WASM right away (`export_openscad` + fallback TypeScript script)**:
   - Whenever the user asks to export a `.scad` model (to `stl` / `binstl`,
     `asciistl`, `3mf`, `obj`, `off`, `svg`, `dxf`, or `csg`), immediately call
     the `export_openscad` MCP tool, which uses the plugin's bundled OpenSCAD
     2026.11 WebAssembly (Manifold) engine directly. Default filenames include
     the active Design History version and (when the model declares or overrides
     a `view` / `view_mode` variable) the active view name
     (`<stem>_v<N>[_<view>].<ext>`, e.g. `file.scad` → `file_v1.stl` or
     `file_v1_print_plate.stl`; customizable via `versionLabel` or explicit
     `outputPath`). If the target file already exists and `overwrite` is not
     `true`, `_YYYYMMDD_hhmmss` is appended automatically before the extension
     (e.g. `file_v1_print_plate_20261225_211652.stl`). When exporting a
     multi-view model for 3D printing, pass `overrides: { view: "print_plate" }`
     (unless the user requests another view).
   - **Sandbox fallback (`scripts/export-wasm.ts`)**: If exporting inside the
     Antigravity MCP sandbox is blocked or disallowed (for example, permission
     or read-only filesystem errors when writing to the workspace), immediately
     run the bundled standalone TypeScript exporter shipped with this skill
     directly via Node.js (runs natively on Node.js ≥ 22 with zero extra
     dependencies and uses the same bundled OpenSCAD WASM binary):
     ```bash
     node "<path/to/this/skill>/scripts/export-wasm.ts" "<input.scad>" --format stl -D 'view="print_plate"'
     ```
     Supported flags: `-o/--output <path>` (defaults to
     `<inputStem>_<version>[_<view>].<ext>`, e.g. `file_v1_print_plate.stl`;
     appends `_YYYYMMDD_hhmmss` if the file already exists unless `--overwrite`
     is passed), `--version <label>` (e.g. `v1`, `v2`, `3`; default `v1`),
     `-f/--format <stl|binstl|asciistl|3mf|obj|off|svg|dxf|csg>`,
     `--backend <manifold|cgal>`, repeatable `-D <key=value>` and `-O <key=value>`,
     `--overwrite`, and `--json`.
   - **Do NOT search for, check for, install, or invoke a local `openscad` CLI
     binary** unless the user **explicitly asks** to use a local installation
     of OpenSCAD.
2. When the user wants to visualize or validate an OpenSCAD model, call the
   `preview_openscad` MCP tool with either `filePath` (for an existing `.scad`
   file in the workspace) or `code` (for an inline OpenSCAD snippet). Always
   include a concise `changeDescription` (200 characters max) summarizing what
   changed in this revision (e.g., `"Raised center boss by 4 mm and added M3
   counterbore"`) so it appears directly in the Design History & Diff panel.
3. When using or checking installed OpenSCAD libraries (e.g., **BOSL2**, **MCAD**, workspace `libraries/`/`vendor/`, `.openscad-libs.json`, or `OPENSCADPATH`), call `list_openscad_libraries` (`{ library?, query?, workspacePath? }`) to inspect real library entry files and top-level `module`/`function` signatures with `file:line` references instead of guessing imports.
4. Prefer the `manifold` backend (the default) for fast CSG evaluation; only
   switch to `cgal` if the user explicitly requests exact CGAL arithmetic.
5. Inspect the returned bounding box (`X × Y × Z` mm), triangle count, and any
   `WARNING:` or `ERROR:` messages from OpenSCAD. If syntax or geometry errors
   are reported, fix the `.scad` source and re-run `preview_openscad`.
6. When authoring or refactoring parametric `.scad` models, follow these
   authoring standards:
   - **Mandatory views (`/* [View] */`)**: Always provide a `print_plate` view
     with every printable part laid flat on `z = 0` and spaced apart in XY
     (`5–10 mm`) ready to slice. Whenever a design has multiple parts or
     mechanical assemblies, also provide `assembled` (mating positions for fit
     inspection) and `exploded` (separated along assembly axes via an
     `explode_distance` slider) views using labeled Customizer enum syntax:
     `view = "print_plate"; // [print_plate:Print Plate, assembled:Assembled, exploded:Exploded]`.
   - **Per-part `color()`**: Assign distinct, high-contrast `color()` values to
     different parts in `assembled` and `exploded` views (OFF exports preserve
     per-face colors in the 3D viewer).
   - **Parametric clearances (`/* [Tolerances] */`)**: Expose tunable FDM fit
     clearances (per-side defaults for a 0.4 mm nozzle: snug `0.15 mm`, sliding
     `0.25 mm`, loose/hinge/bolt `0.35–0.4 mm`) rather than zero-gap fits.
   - **DFAM geometry**: Keep overhangs ≤ 45° (teardrops for horizontal holes,
     sacrificial bridge layers for recessed counterbores), add `0.4–0.6 mm` 45°
     bottom-edge chamfers against elephant's foot, avoid steep underside
     fillets, add internal fillets/ribs at load-bearing corners, and size walls
     as nozzle-width multiples (`≥ 1.2–1.6 mm`).
   - **Customizer hygiene & `assert()`**: Place user-tunable parameters at the
     top of the file with `/* [Section] */`, `//` descriptions, and
     `// [min:step:max]` or `// [val:Label, ...]` hints; put derived constants,
     `eps`, `$fa`/`$fs`, and internal helpers below `/* [Hidden] */`; guard
     geometric invariants with `assert()`.
   - **Modular parts & fast Manifold CSG**: Encapsulate each physical part in
     its own named `module` (local `z = 0`) dispatched by one top-level view
     selector; use adaptive `$fa = 6; $fs = 0.4;` instead of a large global
     `$fn` (reserving local `$fn` for polygons like hex nut traps); prefer 2D
     profiles (`offset()`, `polygon()`) + `linear_extrude()`/`rotate_extrude()`
     over 3D `minkowski()`; extend cutouts by `eps` to avoid coplanar faces;
     and use bundled `DejaVu Sans` / `DejaVu Sans Mono` fonts for `text()`.
6. In non-UI clients such as Antigravity CLI (`agy`) or CLI Remote Control,
   `preview_openscad` automatically writes a self-contained interactive WebGL2
   HTML preview file and reports its path as `Standalone interactive preview HTML: <path>`.
   Share that path with the user (or pass `outputHtmlPath` to save it into an
   artifact/output directory so they can open it directly in a browser or artifact viewer).
7. When the user wants to visually compare geometric changes against Git `HEAD`
   (or another ref like `HEAD~1` or `main`), or compare before/after OpenSCAD
   snippets, call `diff_openscad`. It computes a 3-way Manifold CSG diff (or 2D
   SVG boolean diff) highlighting added geometry in green, removed geometry in
   ghost red, and unchanged geometry in neutral slate — with full **X-Ray (`X`)**
   Fresnel support and `Unchanged / Added / Removed` layer toggles.
8. Every `preview_openscad` call (as well as manual renders, Customizer saves,
   and syntax-error attempts) is recorded in a per-model **Design History**
   iteration timeline drawer (up to 50 disk-persisted iterations, also hydrated
   automatically when opening `.scad` files directly) along with its ≤200-char
   change description (or an auto-generated fallback summary if omitted). Users
   can scrub single versions or drag the vertical non-overlapping `A`/`B` slider
   to compare any two iterations (`HEAD` or `v1..vN`) using a live 3D/2D **Split
   Wipe** curtain or **3-Way CSG / X-Ray Diff**, inspect each revision's change
   notes directly in the Diff panel, and restore earlier iterations.
9. When the user sends spatial pinpoints placed on an older iteration or Diff
   view (e.g., `#1 [v2]` or `#2 [v3→v8, removed]`), check the hidden model
   context for exact 3D coordinates, surface normals, diff channel role, and
   compact unified `.scad` diffs comparing the pinned iteration against the
   latest source before editing the `.scad` file.
