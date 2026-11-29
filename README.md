# OpenSCAD Preview (WASM) for Antigravity & VS Code

A VS Code / OpenVSX **Web Extension** for visualizing `.scad` files directly inside the Antigravity Web and Desktop IDE, powered by the official **OpenSCAD 2026.11-RC1 WebAssembly** build (`OpenSCAD-2026.11-RC1-WebAssembly-web.zip`) with the **Manifold** geometry backend.

## Features

- **Side-by-Side Live Preview**: Keep your normal `.scad` text editor and open the interactive preview beside it via the editor title icon, `Ctrl+K V` / `Cmd+K V`, or `OpenSCAD: Open Preview to the Side`.
- **Active Editor Tracking + Lock/Pin**: A single preview panel automatically follows whichever `.scad` tab is active, with a **Follow / Locked** toggle in the toolbar to pin it to a specific file.
- **Render on Save + Optional Live Typing**: Re-renders automatically on save by default (`F5` for manual render), with a toolbar toggle and setting (`openscad.renderOnType`) for debounced live rendering while typing. In-flight WASM renders can be cancelled instantly.
- **3D Color + Automatic 2D Fallback**:
  - Renders 3D models via `--backend=manifold --export-format=off`, preserving per-face `color()` calls from OpenSCAD.
  - Automatically falls back to an interactive 2D SVG pan/zoom viewer when the top-level object is 2D.
- **Recursive Workspace Dependencies**: Automatically resolves and mounts local workspace files referenced by `include <...>`, `use <...>`, `import("...")`, and `surface("...")` into OpenSCAD's virtual filesystem, and re-renders whenever any referenced dependency is saved.
- **Interactive 3D CAD Viewport (Zero-Dependency WebGL2, Z-up)**:
  - Smooth orbit, pan, and zoom; camera presets (`Iso`, `Top`, `Bottom`, `Front`, `Back`, `Left`, `Right`), `Fit`, and `Perspective / Orthographic` toggle.
  - Adaptive millimeter ground grid, RGB XYZ axes, wireframe/edges overlay, and VS Code theme-aware background.
  - **Model Info HUD**: bounding box dimensions (`X × Y × Z` mm), triangle count, and render duration.
  - **2-Point Measurement Tool**: click two points on the 3D mesh to measure exact Euclidean distance and `ΔX / ΔY / ΔZ` in mm.
- **OpenSCAD Customizer Panel**: Automatically parses top-level parameter assignments (`/* [Section] */`, `// [min:step:max]`, enums, booleans, strings, vectors) into interactive controls, previews live via `-D` overrides, and supports writing values back to the `.scad` file.
- **Diagnostics, Console & Language Support**:
  - Collapsible Webview console drawer showing `ECHO`, `WARNING`, and `ERROR` logs with clickable `file:line` jump links.
  - Publishes OpenSCAD warnings/errors to VS Code Diagnostics (inline squiggles & Problems panel) and the `"OpenSCAD"` Output Channel.
  - Includes built-in `.scad` TextMate syntax highlighting and bracket/comment language configuration.
- **Exports**: Export rendered models directly to **STL**, **OFF**, **3MF**, **SVG**, or **PNG** viewport snapshots.

## Building & Packaging

```bash
# 1. Install dev dependencies (esbuild, typescript, @vscode/vsce)
npm install

# 2. Download & extract OpenSCAD-2026.11-RC1-WebAssembly-web.zip into dist/wasm/
npm run fetch-wasm

# 3. Build extension & webview bundles
npm run build

# 4. Run unit & integration tests
npm test

# 5. Package into a self-contained .vsix (includes dist/wasm/)
npm run package
```

You can override the OpenSCAD WebAssembly archive URL via `OPENSCAD_WASM_URL`:

```bash
OPENSCAD_WASM_URL="https://files.openscad.org/rc/OpenSCAD-2026.11-RC1-WebAssembly-web.zip" npm run fetch-wasm
```

## Extension Settings

| Setting | Default | Description |
| --- | --- | --- |
| `openscad.renderOnType` | `false` | Re-render while typing (debounced) instead of only on save |
| `openscad.renderDebounceMs` | `500` | Debounce interval (ms) when `renderOnType` is enabled |
| `openscad.backend` | `"manifold"` | OpenSCAD CSG backend (`"manifold"` or `"cgal"`) |
| `openscad.defaultProjection` | `"perspective"` | Initial 3D camera projection (`"perspective"` or `"orthographic"`) |
| `openscad.showGrid` | `true` | Display millimeter ground grid |
| `openscad.showAxes` | `true` | Display XYZ coordinate axes |
| `openscad.extraArgs` | `[]` | Additional CLI flags passed to OpenSCAD WASM |
