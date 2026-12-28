// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  RENDER_SCAD_ACTION_REQUIRED_FIELDS,
  type JsonSchemaConditionalRule,
  type ToolInputSchema,
  type ToolOutputSchema,
} from './protocolValidation.ts';

export const VIEWER_RESOURCE_URI = 'ui://openscad/viewer.html';
export const HEALTH_RESOURCE_URI = 'openscad://runtime/health';
export const SERVER_INFO = { name: 'openscad-preview', version: '1.10.0' };

const RENDER_SCAD_ACTION_ALL_OF: readonly JsonSchemaConditionalRule[] = Object.entries(
  RENDER_SCAD_ACTION_REQUIRED_FIELDS
).map(([action, requiredFields]) => ({
  if: {
    properties: { action: { enum: [action] } },
    required: ['action'],
  },
  then: {
    required: [...requiredFields],
  },
}));

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  outputSchema: ToolOutputSchema;
  annotations: ToolAnnotations;
  _meta?: Record<string, unknown>;
}

export const MCP_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'preview_openscad',
    description:
      'Render an OpenSCAD (.scad) file or inline code snippet using OpenSCAD WASM (Manifold backend), record the iteration in the per-model timeline, and display an interactive 3D/2D preview in the Antigravity side panel (or generate a standalone HTML preview with embedded timeline in non-UI CLI clients).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to a .scad file in the workspace to render.',
        },
        code: {
          type: 'string',
          description: 'Inline OpenSCAD source code to render (used when filePath is omitted).',
        },
        displayName: {
          type: 'string',
          description: 'Optional display title for inline snippets.',
        },
        changeDescription: {
          type: 'string',
          maxLength: 200,
          description:
            'Brief summary (200 chars max) of what changed in this revision; displayed in the Design History & Diff panel. If omitted, a compact fallback summary is auto-generated.',
        },
        backend: {
          type: 'string',
          enum: ['manifold', 'cgal'],
          default: 'manifold',
          description: 'OpenSCAD geometry backend.',
        },
        overrides: {
          type: 'object',
          description: 'Optional Customizer parameter overrides passed as -D key=value.',
        },
        outputHtmlPath: {
          type: 'string',
          description:
            'Optional path to write a self-contained interactive HTML 3D/2D preview file. Automatically written to a temporary directory in non-UI clients (such as Antigravity CLI).',
        },
        timeoutMs: {
          type: 'number',
          minimum: 50,
          maximum: 600000,
          description:
            'Optional render timeout override in milliseconds (defaults to OPENSCAD_RENDER_TIMEOUT_MS or 30000).',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        empty: { type: 'boolean' },
        mode: { type: 'string', enum: ['3d', '2d'] },
        format: { type: 'string', enum: ['off', 'svg', 'stl', '3mf'] },
        displayName: { type: 'string' },
        sourceCode: { type: 'string' },
        projectId: { type: 'string' },
        modelKey: { type: 'string' },
        iterationId: { type: 'string' },
        description: { type: 'string' },
        parameters: { type: 'array' },
        overrides: { type: 'object' },
        parameterState: { type: 'object' },
        bounds: { type: 'object' },
        triangleCount: { type: 'number' },
        logs: { type: 'array' },
        durationMs: { type: 'number' },
        cacheHit: { type: 'boolean' },
        depsSha256: { type: 'string' },
        dataText: { type: 'string' },
        dataBase64: { type: 'string' },
        meshDeferred: { type: 'boolean' },
        deferredMeshId: { type: 'string' },
        timeline: { type: 'object' },
        previewHtmlPath: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'OpenSCAD Preview',
          },
        ],
      },
    },
  },
  {
    name: 'diff_openscad',
    description:
      'Render a visual 3-way CSG / 2D SVG geometry diff (unchanged neutral slate, added green, removed ghost red; automatic 2-mesh overlay fallback on non-manifold meshes) comparing a working-tree .scad file against a Git ref (default: HEAD) or comparing inline beforeCode and afterCode snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to a tracked .scad file in a Git repository to diff against ref.',
        },
        ref: {
          type: 'string',
          default: 'HEAD',
          description: 'Git ref to compare against (e.g., HEAD, HEAD~1, main).',
        },
        beforeCode: {
          type: 'string',
          description: 'Inline OpenSCAD source for the Before model (used when filePath is omitted).',
        },
        afterCode: {
          type: 'string',
          description: 'Inline OpenSCAD source for the After/Working model (used when filePath is omitted).',
        },
        projectId: {
          type: 'string',
          description: 'Opaque project ID supplied by the MCP App viewer when clicking Diff HEAD.',
        },
        displayName: {
          type: 'string',
          description: 'Optional display title.',
        },
        backend: {
          type: 'string',
          enum: ['manifold', 'cgal'],
          default: 'manifold',
          description: 'OpenSCAD geometry backend.',
        },
        overrides: {
          type: 'object',
          description: 'Optional Customizer parameter overrides passed as -D key=value.',
        },
        computationMode: {
          type: 'string',
          enum: ['csg3', 'overlay'],
          default: 'csg3',
          description:
            'Diff computation mode (default csg3 for exact 3-way Manifold CSG / 2D SVG diff with automatic overlay fallback).',
        },
        outputHtmlPath: {
          type: 'string',
          description:
            'Optional path to write a self-contained interactive HTML 3D diff preview file.',
        },
        requestKey: {
          type: 'string',
          description: 'Optional request identifier for targeted cancellation.',
        },
        supersedeKey: {
          type: 'string',
          description: 'Optional key to supersede older in-flight diff requests.',
        },
        timeoutMs: {
          type: 'number',
          minimum: 50,
          maximum: 600000,
          description: 'Optional render timeout override in milliseconds.',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        isDiff: { type: 'boolean' },
        empty: { type: 'boolean' },
        mode: { type: 'string', enum: ['3d', '2d'] },
        format: { type: 'string', enum: ['off', 'svg'] },
        computationMode: { type: 'string', enum: ['csg3', 'overlay'] },
        fallbackReason: { type: 'string' },
        displayName: { type: 'string' },
        headRef: { type: 'string' },
        fromDescription: { type: 'string' },
        toDescription: { type: 'string' },
        diffStats: { type: 'object' },
        bounds: { type: 'object' },
        triangleCount: { type: 'number' },
        logs: { type: 'array' },
        durationMs: { type: 'number' },
        cacheHit: { type: 'boolean' },
        previewHtmlPath: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'OpenSCAD 3D Diff',
          },
        ],
      },
    },
  },
  {
    name: 'export_openscad',
    description:
      "Export an OpenSCAD (.scad) file or inline code directly to STL (binary/ASCII), 3MF, OBJ, OFF, SVG, DXF, or CSG using the plugin's bundled OpenSCAD 2026.11 WebAssembly (Manifold) engine. ALWAYS call this tool right away when the user asks to export a model — do NOT search for, check for, or invoke a local openscad CLI installation unless the user explicitly asks to use a local OpenSCAD installation.",
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to a .scad file in the workspace to export.',
        },
        code: {
          type: 'string',
          description: 'Inline OpenSCAD source code to export (used when filePath is omitted).',
        },
        displayName: {
          type: 'string',
          description: 'Optional base filename/title for inline snippets (default: model.scad).',
        },
        format: {
          type: 'string',
          enum: ['stl', 'binstl', 'asciistl', '3mf', 'obj', 'off', 'svg', 'dxf', 'csg'],
          default: 'stl',
          description:
            'Output manufacturing/CAD format (default: stl, which exports binary STL). Supported 3D formats: stl/binstl, asciistl, 3mf, obj, off, csg. Supported 2D formats: svg, dxf.',
        },
        outputPath: {
          type: 'string',
          description:
            'Optional destination file path with an extension matching format. Relative paths resolve next to filePath (within the workspace/Git root) or inside the plugin exports directory for inline code. Defaults to <modelStem>_<version>[_<view>].<ext> (for example, file_v1.stl or file_v1_print_plate.stl when a view parameter is present).',
        },
        versionLabel: {
          type: 'string',
          description:
            'Optional version suffix (for example, "v1", "v2", "3", or "HEAD") appended to the default filename <modelStem>_<version>.<ext> when outputPath is omitted. Defaults to the latest recorded Design History version (or "v1" if unrecorded).',
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description:
            'Whether to replace an existing file at outputPath (default: false; when false and the destination file already exists, appends _YYYYMMDD_hhmmss before the extension, e.g. file_v1_20261225_211652.stl).',
        },
        backend: {
          type: 'string',
          enum: ['manifold', 'cgal'],
          default: 'manifold',
          description: 'OpenSCAD WASM geometry backend.',
        },
        overrides: {
          type: 'object',
          description:
            'Optional Customizer parameter overrides passed as -D key=value (for example, { "view": "print_plate" }).',
        },
        exportOptions: {
          type: 'object',
          description:
            'Optional format-specific OpenSCAD -O export options. For 3mf: unit, colorMode, materialType, decimalPrecision, addMetaData, title, designer, description. For svg: fill, fillColor, stroke, strokeColor, strokeWidth.',
        },
        timeoutMs: {
          type: 'number',
          minimum: 50,
          maximum: 600000,
          description:
            'Optional export timeout override in milliseconds (defaults to OPENSCAD_RENDER_TIMEOUT_MS or 30000).',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        engine: { type: 'string', enum: ['wasm'] },
        backend: { type: 'string', enum: ['manifold', 'cgal'] },
        format: { type: 'string' },
        exportFormat: { type: 'string' },
        displayName: { type: 'string' },
        versionLabel: { type: 'string' },
        viewName: { type: 'string' },
        outputPath: { type: 'string' },
        byteSize: { type: 'number' },
        durationMs: { type: 'number' },
        cacheHit: { type: 'boolean' },
        bounds: { type: 'object' },
        facets: { type: 'number' },
        contours: { type: 'number' },
        warnings: { type: 'array' },
        logs: { type: 'array' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'list_openscad_libraries',
    description:
      'Discover locally installed OpenSCAD libraries (BOSL2, MCAD, OPENSCADPATH, workspace libraries/vendor, .openscad-libs.json, and OS default library folders) and inspect real top-level module/function signatures with file:line references instead of guessing imports.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description:
            'Optional path to a workspace .scad file or directory so workspace-local libraries/, vendor/, and .openscad-libs.json are included.',
        },
        library: {
          type: 'string',
          description:
            'Optional library name filter (e.g. "BOSL2", "MCAD"). When provided, scans top-level module/function signatures in matching libraries.',
        },
        query: {
          type: 'string',
          description:
            'Optional case-insensitive substring query matching library names, file paths, or module/function signatures (e.g. "cuboid", "gear").',
        },
        includeSymbols: {
          type: 'boolean',
          description:
            'Whether to scan and return top-level module/function signatures with file:line (defaults to true when library or query is provided, false otherwise).',
        },
        maxSymbols: {
          type: 'number',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of module/function signatures to return (default: 100, max: 500).',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        searchRoots: { type: 'array' },
        libraries: { type: 'array' },
        symbols: { type: 'array' },
        truncatedSymbols: { type: 'boolean' },
        durationMs: { type: 'number' },
      },
      required: ['ok', 'libraries', 'symbols'],
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'view_scad_file',
    description:
      '[Internal MCP App viewer helper — agents should call preview_openscad] Custom Antigravity file viewer for .scad files.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            resourceUri: { type: 'string' },
          },
          required: ['name', 'resourceUri'],
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        file: { type: 'object' },
      },
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: VIEWER_RESOURCE_URI,
        visibility: ['app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'file',
            title: 'OpenSCAD 3D Viewer',
            extensions: ['.scad'],
          },
        ],
      },
    },
  },
  {
    name: 'render_scad',
    description:
      '[Internal MCP App viewer helper — agents should call preview_openscad] App-only consolidated helper tool for rendering, exporting STL/CAD files to the authorized workspace, cancelling renders, saving annotated PNG snapshots, and managing persisted per-model iteration timelines, diffs, pins, and restore operations from the MCP App viewer.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'render',
            'export',
            'cancel',
            'save_snapshot',
            'list_iterations',
            'get_iteration',
            'diff_iterations',
            'clear_iterations',
            'restore_iteration',
            'save_pins',
            'get_iteration_diff_context',
            'migrate_history_metadata',
          ],
          default: 'render',
          description:
            'Viewer operation to execute. Action-specific required fields: save_snapshot(pngBase64), get_iteration(modelKey,iterationId), diff_iterations(modelKey,fromIterationId,toIterationId), clear_iterations(modelKey), restore_iteration(modelKey,iterationId), save_pins(modelKey,pins), get_iteration_diff_context(modelKey,iterationIds), migrate_history_metadata(modelKey).',
        },
        code: { type: 'string' },
        projectId: { type: 'string' },
        displayName: { type: 'string' },
        changeDescription: {
          type: 'string',
          maxLength: 200,
          description:
            'Optional brief summary (200 chars max) of this revision when recordTrigger is set.',
        },
        description: {
          type: 'string',
          maxLength: 200,
          description: 'Alias for changeDescription.',
        },
        backend: { type: 'string', enum: ['manifold', 'cgal'] },
        overrides: { type: 'object' },
        exportFormat: {
          type: 'string',
          enum: ['off', 'stl', 'binstl', 'asciistl', '3mf', 'obj', 'svg', 'dxf', 'csg'],
        },
        format: {
          type: 'string',
          enum: ['off', 'stl', 'binstl', 'asciistl', '3mf', 'obj', 'svg', 'dxf', 'csg'],
          description: 'Alias for exportFormat when action is export.',
        },
        versionLabel: {
          type: 'string',
          description:
            'When action is export, optional version suffix (e.g. "v1", "v2", "HEAD") for the derived filename <modelStem>_<version>.<ext>.',
        },
        overwrite: {
          type: 'boolean',
          description:
            'When action is export, whether to replace an existing sibling export file (default: false; requires an active session-authorized workspace file when true).',
        },
        requireWorkspace: {
          type: 'boolean',
          description:
            'When action is export without an authorized workspace file, report needsWorkspacePath instead of writing to the plugin exports fallback directory.',
        },
        deferredMeshId: { type: 'string' },
        pngBase64: {
          type: 'string',
          description: 'Base64-encoded PNG image (<= 1 MiB) when action is save_snapshot.',
        },
        requestKey: { type: 'string' },
        supersedeKey: { type: 'string' },
        timeoutMs: {
          type: 'number',
          minimum: 50,
          maximum: 600000,
        },
        recordTrigger: {
          type: 'string',
          enum: ['manual', 'customizer_save'],
          description:
            'Records this render into the model iteration timeline (manual Render click or Customizer Save). Omit for live slider drags and view_scad_file.',
        },
        iterationLabel: {
          type: 'string',
          description:
            'Optional iteration or diff range label (e.g. "v2", "v3-v8") for snapshot filename tagging when action is save_snapshot.',
        },
        modelKey: {
          type: 'string',
          description: '64-hex SHA-256 model timeline identifier.',
        },
        iterationId: {
          type: 'string',
          description:
            'Iteration identifier (e.g. "iter_0001_..." or "git_head") for get_iteration, restore_iteration, or export.',
        },
        fromIterationId: {
          type: 'string',
          description: 'Baseline iteration identifier (or "git_head") for diff_iterations.',
        },
        toIterationId: {
          type: 'string',
          description: 'Target iteration identifier (or "git_head") for diff_iterations.',
        },
        mode: {
          type: 'string',
          enum: ['overlay', 'csg3'],
          default: 'csg3',
          description:
            'Diff mode for diff_iterations ("overlay" for instant drag preview, "csg3" for exact 3-way CSG / 2D SVG diff).',
        },
        ref: {
          type: 'string',
          default: 'HEAD',
          description: 'Optional Git ref when resolving git_head baseline.',
        },
        expectedCurrentDepsSha256: {
          type: 'string',
          description: 'Expected current depsSha256 for disk drift guard during restore_iteration.',
        },
        force: {
          type: 'boolean',
          description:
            'Bypass drift guard during restore_iteration after explicit user confirmation.',
        },
        pins: {
          type: 'array',
          description: 'Unified cross-iteration SpatialPin[] list to persist when action is save_pins.',
        },
        iterationIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Historical iteration IDs to diff against targetIterationId when action is get_iteration_diff_context.',
        },
        targetIterationId: {
          type: 'string',
          description:
            'Optional target iteration ID for get_iteration_diff_context (defaults to latest recorded iteration).',
        },
        maxChars: {
          type: 'number',
          minimum: 64,
          maximum: 200000,
          description: 'Optional per-diff character budget for get_iteration_diff_context.',
        },
      },
      allOf: RENDER_SCAD_ACTION_ALL_OF,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        error: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

export function findToolDefinition(name: string): ToolDefinition | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
