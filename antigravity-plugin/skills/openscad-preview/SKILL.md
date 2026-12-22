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
   file in the workspace) or `code` (for an inline OpenSCAD snippet). Always
   include a concise `changeDescription` (200 characters max) summarizing what
   changed in this revision (e.g., `"Raised center boss by 4 mm and added M3
   counterbore"`) so it appears directly in the Design History & Diff panel.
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
   snippets, call `diff_openscad`. It computes a 3-way Manifold CSG diff (or 2D
   SVG boolean diff) highlighting added geometry in green, removed geometry in
   ghost red, and unchanged geometry in neutral slate — with full **X-Ray (`X`)**
   Fresnel support and `Unchanged / Added / Removed` layer toggles.
7. Every `preview_openscad` call (as well as manual renders, Customizer saves,
   and syntax-error attempts) is recorded in a per-model **Design History**
   iteration timeline drawer (up to 50 disk-persisted iterations, also hydrated
   automatically when opening `.scad` files directly) along with its ≤200-char
   change description (or an auto-generated fallback summary if omitted). Users
   can scrub single versions or drag the vertical non-overlapping `A`/`B` slider
   to compare any two iterations (`HEAD` or `v1..vN`) using a live 3D/2D **Split
   Wipe** curtain or **3-Way CSG / X-Ray Diff**, inspect each revision's change
   notes directly in the Diff panel, and restore earlier iterations.
8. When the user sends spatial pinpoints placed on an older iteration or Diff
   view (e.g., `#1 [v2]` or `#2 [v3→v8, removed]`), check the hidden model
   context for exact 3D coordinates, surface normals, diff channel role, and
   compact unified `.scad` diffs comparing the pinned iteration against the
   latest source before editing the `.scad` file.
