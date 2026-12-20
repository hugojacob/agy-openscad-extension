---
name: openscad-preview
description: >-
  Render, inspect, and preview OpenSCAD (.scad) 3D and 2D models interactively
  in Antigravity. Use when the user asks to preview a .scad file, check model
  dimensions or geometry warnings, tweak Customizer parameters, or create a new
  parametric OpenSCAD design.
---

<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

## Instructions

1. When the user wants to visualize or validate an OpenSCAD model, call the
   `preview_openscad` MCP tool with either `filePath` (for an existing `.scad`
   file in the workspace) or `code` (for an inline OpenSCAD snippet).
2. Prefer the `manifold` backend (the default) for fast CSG evaluation; only
   switch to `cgal` if the user explicitly requests exact CGAL arithmetic.
3. Inspect the returned bounding box (`X × Y × Z` mm), triangle count, and any
   `WARNING:` or `ERROR:` messages from OpenSCAD. If syntax or geometry errors
   are reported, fix the `.scad` source and re-run `preview_openscad`.
4. When authoring parametric models, place tunable variables at the top of the
   file using standard OpenSCAD Customizer comments (`/* [Section] */` and
   `// [min:step:max]`) so the interactive Customizer drawer in the preview UI
   automatically exposes sliders and dropdowns.
5. In non-UI clients such as Antigravity CLI (`agy`) or CLI Remote Control,
   `preview_openscad` automatically writes a self-contained interactive WebGL2
   HTML preview file and reports its path as `Standalone interactive preview HTML: <path>`.
   Share that path with the user (or pass `outputHtmlPath` to save it into an
   artifact/output directory so they can open it directly in a browser or artifact viewer).
6. When the user wants to visually compare geometric changes against Git `HEAD`
   (or another ref like `HEAD~1` or `main`), or compare before/after OpenSCAD
   snippets, call `diff_openscad`. It renders the working/after model in green
   overlaid with the before/`HEAD` model in translucent red, with interactive
   **Overlay / After / Before** toggles in the viewer.
