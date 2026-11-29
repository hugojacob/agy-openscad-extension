import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseOffMesh } from '../shared/offParser.ts';
import {
  extractDependencies,
  formatOpenScadValue,
  normalizeVirtualPath,
  parseCustomizerParameters,
  parseOpenScadLogLine,
} from '../shared/openscadParser.ts';
import type { LogEntry, RenderBackend, WorkspaceFilePayload } from '../shared/protocol.ts';

const VIEWER_RESOURCE_URI = 'ui://openscad/viewer.html';
const SERVER_INFO = { name: 'openscad-preview', version: '0.1.0' };
const MAX_INLINE_MESH_BYTES = 750 * 1024; // Stay well under Antigravity's 1 MiB trajectory step limit

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface EmscriptenFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string | Uint8Array): void;
  readFile(path: string, opts?: { encoding?: 'binary' | 'utf8' }): Uint8Array;
  chdir(path: string): void;
}

interface OpenScadModuleInstance {
  FS: EmscriptenFS;
  callMain(args: string[]): number | void;
}

type OpenScadFactory = (options: {
  noInitialRun?: boolean;
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void
  ) => Record<string, never>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<OpenScadModuleInstance>;

let openscadFactory: OpenScadFactory | null = null;
let compiledWasmModule: WebAssembly.Module | null = null;
let cachedWasmPath = '';
let cachedJsPath = '';

const TEXT_EXTENSIONS = new Set(['.scad', '.txt', '.dat', '.svg', '.dxf', '.off', '.csv']);

function getPluginRoot(): string {
  if (process.env.PLUGIN_ROOT) {
    return resolve(process.env.PLUGIN_ROOT);
  }
  return resolve(dirname(new URL(import.meta.url).pathname), '..');
}

function resolveWasmDir(): string {
  const candidates = [
    process.env.OPENSCAD_WASM_DIR,
    join(getPluginRoot(), 'wasm'),
    resolve(getPluginRoot(), '..', 'dist', 'wasm'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (existsSync(join(dir, 'openscad.js')) && existsSync(join(dir, 'openscad.wasm'))) {
      return dir;
    }
  }
  return join(getPluginRoot(), 'wasm');
}

async function ensureOpenScadLoaded(): Promise<void> {
  if (openscadFactory && compiledWasmModule) {
    return;
  }
  const wasmDir = resolveWasmDir();
  const jsPath = join(wasmDir, 'openscad.js');
  const wasmPath = join(wasmDir, 'openscad.wasm');

  if (!existsSync(jsPath) || !existsSync(wasmPath)) {
    throw new Error(
      `OpenSCAD WebAssembly files not found in ${wasmDir}. ` +
        `Run "npm run fetch-wasm && npm run build:plugin" to bundle OpenSCAD-2026.11-RC1 WebAssembly.`
    );
  }

  const wasmBytes = readFileSync(wasmPath);
  compiledWasmModule = await WebAssembly.compile(wasmBytes);
  cachedWasmPath = wasmPath;
  cachedJsPath = jsPath;

  const mod = (await import(pathToFileURL(jsPath).href)) as {
    default?: OpenScadFactory;
    OpenSCAD?: OpenScadFactory;
  };
  const factory = mod.default ?? mod.OpenSCAD;
  if (typeof factory !== 'function') {
    throw new Error('openscad.js did not export a default OpenSCAD factory function.');
  }
  openscadFactory = factory;
}

function collectLocalFileBundle(entryFilePath: string): {
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
} {
  const absEntry = resolve(entryFilePath);
  const rootDir = dirname(absEntry);
  const visited = new Set<string>();
  const queue: string[] = [absEntry];
  const files: WorkspaceFilePayload[] = [];
  let entrySource = '';

  while (queue.length > 0 && files.length < 200) {
    const curr = queue.shift()!;
    if (visited.has(curr) || !existsSync(curr)) {
      continue;
    }
    visited.add(curr);

    const relPath = relative(rootDir, curr).replace(/\\/g, '/');
    if (relPath.startsWith('..') || isAbsolute(relPath)) {
      continue;
    }

    const lower = relPath.toLowerCase();
    const isText = Array.from(TEXT_EXTENSIONS).some((ext) => lower.endsWith(ext));
    let textContent: string | undefined;
    if (isText) {
      textContent = readFileSync(curr, 'utf8');
      if (curr === absEntry) {
        entrySource = textContent;
      }
      files.push({ path: relPath, content: textContent, encoding: 'utf8' });
    } else {
      const bin = readFileSync(curr);
      files.push({ path: relPath, content: bin.toString('base64'), encoding: 'base64' });
    }

    if (textContent !== undefined && lower.endsWith('.scad')) {
      for (const dep of extractDependencies(textContent)) {
        const candidate = resolve(dirname(curr), dep.path);
        const relCand = relative(rootDir, candidate).replace(/\\/g, '/');
        if (
          !relCand.startsWith('..') &&
          !isAbsolute(relCand) &&
          existsSync(candidate) &&
          statSync(candidate).isFile()
        ) {
          queue.push(candidate);
        }
      }
    }
  }

  return {
    entryFile: relative(rootDir, absEntry).replace(/\\/g, '/'),
    sourceCode: entrySource,
    files,
  };
}

async function runOpenScad(
  files: WorkspaceFilePayload[],
  entryFile: string,
  args: string[],
  outputPath: string
): Promise<{ ok: boolean; data?: Uint8Array; logs: LogEntry[]; rawOutput: string[] }> {
  await ensureOpenScadLoaded();
  if (!openscadFactory || !compiledWasmModule) {
    throw new Error('OpenSCAD WASM not loaded.');
  }

  const safeEntry = normalizeVirtualPath(entryFile);
  if (!safeEntry) {
    throw new Error(`Invalid entry file path: "${entryFile}"`);
  }

  const logs: LogEntry[] = [];
  const rawOutput: string[] = [];
  const handleLine = (text: string): void => {
    rawOutput.push(text);
    const parsed = parseOpenScadLogLine(text);
    if (parsed) {
      logs.push(parsed);
    }
  };

  const wasmModule = compiledWasmModule;
  let rejectInit: ((err: unknown) => void) | undefined;
  const initFailure = new Promise<never>((_, reject) => {
    rejectInit = reject;
  });

  const instancePromise = openscadFactory({
    noInitialRun: true,
    locateFile: (p: string) => (p.endsWith('.wasm') ? cachedWasmPath : resolve(dirname(cachedJsPath), p)),
    instantiateWasm: (imports, successCallback) => {
      WebAssembly.instantiate(wasmModule, imports)
        .then((inst) => successCallback(inst, wasmModule))
        .catch((err) => rejectInit?.(err));
      return {};
    },
    print: handleLine,
    printErr: handleLine,
  });

  const instance = await Promise.race([instancePromise, initFailure]);
  instance.FS.mkdirTree('/work');
  instance.FS.mkdirTree('/out');

  for (const file of files) {
    const safeRel = normalizeVirtualPath(file.path);
    if (!safeRel) continue;
    const full = `/work/${safeRel}`;
    const parent = full.slice(0, full.lastIndexOf('/'));
    if (parent) instance.FS.mkdirTree(parent);
    if (file.encoding === 'base64') {
      instance.FS.writeFile(full, Uint8Array.from(Buffer.from(file.content, 'base64')));
    } else {
      instance.FS.writeFile(full, file.content);
    }
  }

  instance.FS.chdir('/work');
  const fullArgs = [...args, '-o', outputPath, `/work/${safeEntry}`];

  let exitCode = 0;
  try {
    const ret = instance.callMain(fullArgs);
    exitCode = typeof ret === 'number' ? ret : 0;
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'status' in err) {
      exitCode = Number((err as { status: number }).status);
    } else {
      throw err;
    }
  }

  if (exitCode !== 0) {
    return { ok: false, logs, rawOutput };
  }

  try {
    const data = instance.FS.readFile(outputPath, { encoding: 'binary' });
    return { ok: true, data, logs, rawOutput };
  } catch {
    return { ok: false, logs, rawOutput };
  }
}

async function evaluateScad(params: {
  code?: string;
  filePath?: string;
  displayName?: string;
  backend?: RenderBackend;
  overrides?: Record<string, number | boolean | string | number[]>;
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg';
  omitLargeMesh?: boolean;
}) {
  const start = performance.now();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let sourceCode = params.code ?? '';
  let files: WorkspaceFilePayload[] = [];

  if (params.filePath) {
    const bundle = collectLocalFileBundle(params.filePath);
    entryFile = bundle.entryFile;
    sourceCode = bundle.sourceCode;
    files = bundle.files;
    displayName = params.displayName || entryFile;
  } else {
    files = [{ path: entryFile, content: sourceCode, encoding: 'utf8' }];
  }

  const parameters = parseCustomizerParameters(sourceCode);
  const baseArgs = [`--backend=${backend}`];
  for (const [k, v] of Object.entries(overrides)) {
    baseArgs.push('-D', `${k}=${formatOpenScadValue(v)}`);
  }

  const fmt = params.exportFormat ?? 'off';
  const flagMap = { off: 'off', stl: 'binstl', '3mf': '3mf', svg: 'svg' } as const;
  let result = await runOpenScad(
    files,
    entryFile,
    [...baseArgs, `--export-format=${flagMap[fmt]}`],
    `/out/model.${fmt}`
  );
  let mode: '3d' | '2d' = fmt === 'svg' ? '2d' : '3d';
  let actualFormat: 'off' | 'stl' | '3mf' | 'svg' = fmt;

  if (
    !result.ok &&
    !params.exportFormat &&
    result.rawOutput.some((l) => /not a 3D object/i.test(l))
  ) {
    result = await runOpenScad(
      files,
      entryFile,
      [...baseArgs, '--export-format=svg'],
      '/out/model.svg'
    );
    mode = '2d';
    actualFormat = 'svg';
  }

  const durationMs = Math.round(performance.now() - start);
  if (!result.ok || !result.data) {
    const errText =
      result.logs.find((l) => l.severity === 'error')?.message ||
      'OpenSCAD failed to produce geometry.';
    return {
      isError: true,
      content: [{ type: 'text', text: `OpenSCAD render failed (${durationMs} ms): ${errText}` }],
      structuredContent: {
        ok: false,
        error: errText,
        displayName,
        sourceCode,
        parameters,
        logs: result.logs,
        durationMs,
      },
    };
  }

  let summary = `Rendered ${displayName} (${mode.toUpperCase()} ${actualFormat.toUpperCase()}) in ${durationMs} ms.`;
  let bounds: ReturnType<typeof parseOffMesh>['bounds'] | undefined;
  let triangleCount: number | undefined;
  let dataText: string | undefined;
  let dataBase64: string | undefined;

  if (actualFormat === 'off') {
    const offStr = Buffer.from(result.data).toString('utf8');
    const mesh = parseOffMesh(offStr);
    bounds = mesh.bounds;
    triangleCount = mesh.triangleCount;
    const [sx, sy, sz] = mesh.bounds.size;
    summary =
      `Rendered ${displayName} in ${durationMs} ms — ` +
      `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm, ` +
      `${mesh.triangleCount.toLocaleString()} triangles.`;
    if (!params.omitLargeMesh || result.data.byteLength <= MAX_INLINE_MESH_BYTES) {
      dataText = offStr;
    }
  } else if (actualFormat === 'svg') {
    dataText = Buffer.from(result.data).toString('utf8');
  } else {
    dataBase64 = Buffer.from(result.data).toString('base64');
  }

  const warnCount = result.logs.filter((l) => l.severity === 'warning').length;
  if (warnCount > 0) {
    summary += ` (${warnCount} warning${warnCount === 1 ? '' : 's'})`;
  }

  return {
    isError: false,
    content: [{ type: 'text', text: summary }],
    structuredContent: {
      ok: true,
      mode,
      format: actualFormat,
      displayName,
      sourceCode,
      parameters,
      overrides,
      bounds,
      triangleCount,
      logs: result.logs,
      durationMs,
      dataText,
      dataBase64,
      meshDeferred: actualFormat === 'off' && dataText === undefined,
    },
  };
}

function getViewerHtml(): string {
  const htmlPath = join(dirname(new URL(import.meta.url).pathname), 'viewer.html');
  return readFileSync(htmlPath, 'utf8');
}

const TOOLS = [
  {
    name: 'preview_openscad',
    description:
      'Render an OpenSCAD (.scad) file or inline code snippet using OpenSCAD WASM (Manifold backend) and display an interactive 3D/2D preview in the Antigravity side panel.',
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
      },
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
    name: 'view_scad_file',
    description: 'Custom Antigravity file viewer for .scad files.',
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
    description: 'App-only helper tool for rendering OpenSCAD source from the MCP App viewer.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        filePath: { type: 'string' },
        displayName: { type: 'string' },
        backend: { type: 'string', enum: ['manifold', 'cgal'] },
        overrides: { type: 'object' },
        exportFormat: { type: 'string', enum: ['off', 'stl', '3mf', 'svg'] },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const { id, method, params } = req;

  // Notifications have no id and expect no response
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params?.protocolVersion as string) || '2025-03-26',
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              extensions: {
                'io.modelcontextprotocol/ui': {},
              },
            },
          },
        });
        return;
      }

      case 'ping': {
        sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      case 'tools/list': {
        sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      case 'resources/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: VIEWER_RESOURCE_URI,
                name: 'OpenSCAD Interactive 3D/2D Viewer',
                description: 'WebGL2 CAD 3D and 2D SVG viewer for OpenSCAD models.',
                mimeType: 'text/html;profile=mcp-app',
              },
            ],
          },
        });
        return;
      }

      case 'resources/read': {
        const uri = params?.uri as string | undefined;
        if (uri !== VIEWER_RESOURCE_URI) {
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Unknown resource URI: ${String(uri)}` },
          });
          return;
        }
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: VIEWER_RESOURCE_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: getViewerHtml(),
              },
            ],
          },
        });
        return;
      }

      case 'tools/call': {
        const toolName = params?.name as string | undefined;
        const args = (params?.arguments ?? {}) as Record<string, unknown>;

        if (toolName === 'view_scad_file') {
          const file = args.file as { name?: string; resourceUri?: string } | undefined;
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Opened ${file?.name ?? 'OpenSCAD file'} in viewer.` }],
              structuredContent: {
                file: file ?? null,
              },
            },
          });
          return;
        }

        if (toolName === 'preview_openscad' || toolName === 'render_scad') {
          const evalResult = await evaluateScad({
            code: typeof args.code === 'string' ? args.code : undefined,
            filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
            displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
            backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
            overrides:
              typeof args.overrides === 'object' && args.overrides !== null
                ? (args.overrides as Record<string, number | boolean | string | number[]>)
                : undefined,
            exportFormat:
              args.exportFormat === 'stl' ||
              args.exportFormat === 'off' ||
              args.exportFormat === '3mf' ||
              args.exportFormat === 'svg'
                ? args.exportFormat
                : undefined,
            omitLargeMesh: toolName === 'preview_openscad',
          });
          sendJsonRpc({ jsonrpc: '2.0', id, result: evalResult });
          return;
        }

        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${String(toolName)}` },
        });
        return;
      }

      default: {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as JsonRpcRequest;
    void handleRequest(parsed);
  } catch {
    // Ignore malformed stdin lines
  }
});
