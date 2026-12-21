// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { computeDiffStats, formatSignedDelta, isValidGitRef } from '../shared/geometryDiff.ts';
import { parseOffMesh } from '../shared/offParser.ts';
import {
  extractDependencies,
  formatOpenScadValue,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type { RenderBackend, WorkspaceFilePayload } from '../shared/protocol.ts';
import { saveSnapshotPng } from './snapshotStore.ts';
import {
  WasmWorkerPool,
  computeDepsSha256,
  resolveWorkerScriptPath,
  type CustomizerOverrideValue,
  type WasmRenderResponse,
} from './wasmEngine.ts';
import type { BundledFontData, WasmOutputSpec } from './wasmWorkerTypes.ts';

const VIEWER_RESOURCE_URI = 'ui://openscad/viewer.html';
const SERVER_INFO = { name: 'openscad-preview', version: '1.3.0' };
const MAX_INLINE_MESH_BYTES = 750 * 1024; // Stay well under Antigravity's 1 MiB trajectory step limit
const VALID_DEFINE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
let clientSupportsUi = false;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

let wasmPool: WasmWorkerPool | null = null;
let cachedFonts: BundledFontData[] | null = null;
const known2dRenderKeys = new Set<string>();

const FONTS_CONF_XML = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/fonts</dir>
  <cachedir>/tmp/fc-cache</cachedir>
  <alias>
    <family>sans-serif</family>
    <prefer><family>DejaVu Sans</family><family>Arial</family><family>Helvetica</family></prefer>
  </alias>
  <alias>
    <family>Liberation Sans</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Arial</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Helvetica</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>serif</family>
    <prefer><family>DejaVu Serif</family></prefer>
  </alias>
  <alias>
    <family>monospace</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
</fontconfig>
`;

function loadAvailableFonts(): Array<{ name: string; bytes: Uint8Array }> {
  if (cachedFonts !== null) {
    return cachedFonts;
  }
  const found: Array<{ name: string; bytes: Uint8Array }> = [];
  const seen = new Set<string>();

  const candidateDirs = [
    join(getPluginRoot(), 'fonts'),
    '/usr/share/fonts/truetype/dejavu',
    '/usr/share/fonts/truetype/liberation',
    '/System/Library/Fonts/Supplemental',
    '/Library/Fonts',
  ];

  const preferredNames = new Set([
    'DejaVuSans.ttf',
    'DejaVuSans-Bold.ttf',
    'DejaVuSerif.ttf',
    'DejaVuSansMono.ttf',
    'LiberationSans-Regular.ttf',
    'LiberationSans-Bold.ttf',
    'Arial.ttf',
    'Arial Bold.ttf',
  ]);

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        const lower = entry.toLowerCase();
        if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) continue;
        // For bundled plugin fonts dir, load all fonts; for OS dirs, load only preferred lightweight fonts
        const isBundledDir = dir === join(getPluginRoot(), 'fonts');
        if (!isBundledDir && !preferredNames.has(entry)) continue;
        if (seen.has(entry)) continue;
        const full = join(dir, entry);
        if (!statSync(full).isFile()) continue;
        seen.add(entry);
        found.push({ name: entry, bytes: new Uint8Array(readFileSync(full)) });
      }
    } catch {
      // Ignore unreadable font dirs
    }
    if (found.length > 0 && dir === join(getPluginRoot(), 'fonts')) {
      break;
    }
  }

  cachedFonts = found;
  return found;
}

interface CachedDeferredAsset {
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  dataText: string;
}

const deferredMeshCache = new Map<string, CachedDeferredAsset>();
let deferredCounter = 0;

/** Maps opaque projectId -> model-authorized .scad filePath (prevents arbitrary iframe file reads) */
const authorizedProjects = new Map<string, string>();
let projectCounter = 0;

function registerAuthorizedProject(absFilePath: string): string {
  for (const [id, existing] of authorizedProjects.entries()) {
    if (existing === absFilePath) {
      return id;
    }
  }
  const id = `proj_${++projectCounter}`;
  authorizedProjects.set(id, absFilePath);
  if (authorizedProjects.size > 20) {
    const oldest = authorizedProjects.keys().next().value;
    if (oldest) authorizedProjects.delete(oldest);
  }
  return id;
}

function cacheDeferredAsset(asset: CachedDeferredAsset): string {
  const id = `mesh_${++deferredCounter}`;
  deferredMeshCache.set(id, asset);
  if (deferredMeshCache.size > 5) {
    const oldest = deferredMeshCache.keys().next().value;
    if (oldest) deferredMeshCache.delete(oldest);
  }
  return id;
}

const TEXT_EXTENSIONS = new Set(['.scad', '.txt', '.dat', '.svg', '.dxf', '.off', '.csv']);

function getServerDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function getPluginRoot(): string {
  if (process.env.PLUGIN_ROOT) {
    return resolve(process.env.PLUGIN_ROOT);
  }
  return resolve(getServerDir(), '..');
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

function getWasmPool(): WasmWorkerPool {
  if (!wasmPool) {
    wasmPool = new WasmWorkerPool({
      wasmDir: resolveWasmDir(),
      workerScriptPath: resolveWorkerScriptPath(getServerDir(), getPluginRoot()),
      fonts: loadAvailableFonts(),
      fontsConfXml: FONTS_CONF_XML,
    });
  }
  return wasmPool;
}

function remember2dRenderKey(key: string): void {
  known2dRenderKeys.add(key);
  if (known2dRenderKeys.size > 64) {
    const oldest = known2dRenderKeys.values().next().value;
    if (oldest) known2dRenderKeys.delete(oldest);
  }
}

function isWithinRealRoot(realRoot: string, candidatePath: string): string | null {
  try {
    const realCand = realpathSync(candidatePath);
    const rel = relative(realRoot, realCand).replace(/\\/g, '/');
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      return null;
    }
    return rel;
  } catch {
    return null;
  }
}

function collectLocalFileBundle(entryFilePath: string): {
  absEntry: string;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
} {
  const resolvedEntry = resolve(entryFilePath);
  if (!resolvedEntry.toLowerCase().endsWith('.scad')) {
    throw new Error(`Entry file must be a .scad file: "${entryFilePath}"`);
  }
  if (!existsSync(resolvedEntry) || !statSync(resolvedEntry).isFile()) {
    throw new Error(`OpenSCAD file not found: "${entryFilePath}"`);
  }

  const realEntry = realpathSync(resolvedEntry);
  const realRoot = dirname(realEntry);
  const visited = new Set<string>();
  const queue: string[] = [realEntry];
  const files: WorkspaceFilePayload[] = [];
  let entrySource = '';

  while (queue.length > 0 && files.length < 200) {
    const curr = queue.shift()!;
    if (visited.has(curr) || !existsSync(curr)) {
      continue;
    }

    const relPath = isWithinRealRoot(realRoot, curr);
    if (!relPath) {
      continue;
    }
    const realCurr = realpathSync(curr);
    if (visited.has(realCurr)) {
      continue;
    }
    visited.add(realCurr);

    const lower = relPath.toLowerCase();
    const isText = Array.from(TEXT_EXTENSIONS).some((ext) => lower.endsWith(ext));
    let textContent: string | undefined;
    if (isText) {
      textContent = readFileSync(realCurr, 'utf8');
      if (realCurr === realEntry) {
        entrySource = textContent;
      }
      files.push({ path: relPath, content: textContent, encoding: 'utf8' });
    } else {
      const bin = readFileSync(realCurr);
      files.push({ path: relPath, content: bin.toString('base64'), encoding: 'base64' });
    }

    if (textContent !== undefined && lower.endsWith('.scad')) {
      for (const dep of extractDependencies(textContent)) {
        const candidates = [resolve(dirname(realCurr), dep.path), resolve(realRoot, dep.path)];
        for (const candidate of candidates) {
          if (
            existsSync(candidate) &&
            statSync(candidate).isFile() &&
            isWithinRealRoot(realRoot, candidate)
          ) {
            queue.push(candidate);
            break;
          }
        }
      }
    }
  }

  return {
    absEntry: realEntry,
    entryFile: relative(realRoot, realEntry).replace(/\\/g, '/'),
    sourceCode: entrySource,
    files,
  };
}

async function runOpenScad(params: {
  files: WorkspaceFilePayload[];
  entryFile: string;
  backend: RenderBackend;
  args: string[];
  overrides?: Record<string, CustomizerOverrideValue>;
  outputs: WasmOutputSpec[];
  includeSummary?: boolean;
  libraryFiles?: WorkspaceFilePayload[];
  preRunEnv?: Record<string, string>;
  timeoutMs?: number;
  supersedeKey?: string;
  requestKey?: string;
  rpcRequestId?: string | number;
}): Promise<WasmRenderResponse> {
  return await getWasmPool().render(params);
}

function sanitizeOverrides(
  raw: unknown
): Record<string, number | boolean | string | number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, number | boolean | string | number[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_DEFINE_KEY.test(k)) {
      continue;
    }
    if (
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      typeof v === 'string' ||
      (Array.isArray(v) && v.every((item) => typeof item === 'number'))
    ) {
      clean[k] = v as number | boolean | string | number[];
    }
  }
  return clean;
}

async function evaluateScad(params: {
  code?: string;
  filePath?: string;
  projectId?: string;
  displayName?: string;
  backend?: RenderBackend;
  overrides?: Record<string, CustomizerOverrideValue>;
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg';
  omitLargeMesh?: boolean;
  writeHtmlPreview?: boolean;
  outputHtmlPath?: string;
  requestKey?: string;
  supersedeKey?: string;
  timeoutMs?: number;
  rpcRequestId?: string | number;
}) {
  const start = performance.now();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let sourceCode = params.code ?? '';
  let files: WorkspaceFilePayload[] = [];
  let projectId: string | undefined = params.projectId;

  if (!params.filePath && !projectId && !sourceCode.trim()) {
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: 'No OpenSCAD file selected. Open a .scad file in the workspace or ask the agent to preview a .scad file or OpenSCAD code snippet.',
        },
      ],
      structuredContent: {
        ok: true,
        empty: true,
        displayName: 'OpenSCAD Preview',
        sourceCode: '',
        parameters: [],
        overrides: {},
        logs: [],
        durationMs: 0,
      },
    };
  }

  try {
    const resolvedFilePath =
      params.filePath ?? (projectId ? authorizedProjects.get(projectId) : undefined);

    if (projectId && !resolvedFilePath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }

    if (resolvedFilePath) {
      const bundle = collectLocalFileBundle(resolvedFilePath);
      entryFile = bundle.entryFile;
      sourceCode = bundle.sourceCode;
      files = bundle.files;
      displayName = params.displayName || entryFile;
      projectId = registerAuthorizedProject(bundle.absEntry);
    } else {
      files = [{ path: entryFile, content: sourceCode, encoding: 'utf8' }];
    }

    const parameters = parseCustomizerParameters(sourceCode);
    const baseArgs = [`--backend=${backend}`];
    for (const [k, v] of Object.entries(overrides)) {
      if (VALID_DEFINE_KEY.test(k)) {
        baseArgs.push('-D', `${k}=${formatOpenScadValue(v)}`);
      }
    }

    const precomputedDepsHash = computeDepsSha256({ entryFile, files, overrides });
    const known2dKey = `${precomputedDepsHash}:${backend}`;
    const prefer2dDirect = !params.exportFormat && known2dRenderKeys.has(known2dKey);

    const fmt = params.exportFormat ?? (prefer2dDirect ? 'svg' : 'off');
    const flagMap = { off: 'off', stl: 'binstl', '3mf': '3mf', svg: 'svg' } as const;
    let result = await runOpenScad({
      files,
      entryFile,
      backend,
      args: [...baseArgs],
      overrides,
      outputs: [{ path: `/out/model.${fmt}`, exportFormat: flagMap[fmt] }],
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    let mode: '3d' | '2d' = fmt === 'svg' ? '2d' : '3d';
    let actualFormat: 'off' | 'stl' | '3mf' | 'svg' = fmt;

    if (
      !result.ok &&
      !result.cancelled &&
      !result.timedOut &&
      !params.exportFormat &&
      actualFormat === 'off' &&
      result.rawOutput.some((l) => /not a 3D object/i.test(l))
    ) {
      result = await runOpenScad({
        files,
        entryFile,
        backend,
        args: [...baseArgs],
        overrides,
        outputs: [{ path: '/out/model.svg', exportFormat: 'svg' }],
        timeoutMs: params.timeoutMs,
        supersedeKey: params.supersedeKey,
        requestKey: params.requestKey,
        rpcRequestId: params.rpcRequestId,
      });
      mode = '2d';
      actualFormat = 'svg';
      if (result.ok) {
        remember2dRenderKey(known2dKey);
      }
    }

    const durationMs = Math.round(performance.now() - start);
    if (!result.ok || !result.data) {
      const errText =
        result.error ||
        result.logs.find((l) => l.severity === 'error')?.message ||
        'OpenSCAD failed to produce geometry.';
      const prefix = result.cancelled
        ? 'OpenSCAD render cancelled'
        : result.timedOut
          ? 'OpenSCAD render timed out'
          : 'OpenSCAD render failed';
      return {
        isError: !result.cancelled,
        content: [{ type: 'text', text: `${prefix} (${durationMs} ms): ${errText}` }],
        structuredContent: {
          ok: false,
          cancelled: Boolean(result.cancelled),
          superseded: Boolean(result.superseded),
          timedOut: Boolean(result.timedOut),
          error: errText,
          displayName,
          sourceCode,
          projectId,
          parameters,
          overrides,
          logs: result.logs,
          durationMs,
          depsSha256: result.depsSha256,
          cacheHit: false,
        },
      };
    }

    let summary = `Rendered ${displayName} (${mode.toUpperCase()} ${actualFormat.toUpperCase()}) in ${durationMs} ms.`;
    let bounds: ReturnType<typeof parseOffMesh>['bounds'] | undefined;
    let triangleCount: number | undefined;
    let dataText: string | undefined;
    let fullDataText: string | undefined;
    let dataBase64: string | undefined;
    let deferredMeshId: string | undefined;

    if (actualFormat === 'off') {
      const offStr = Buffer.from(result.data).toString('utf8');
      fullDataText = offStr;
      const mesh = parseOffMesh(offStr);
      bounds = mesh.bounds;
      triangleCount = mesh.triangleCount;
      const [sx, sy, sz] = mesh.bounds.size;
      summary =
        `Rendered ${displayName} in ${durationMs} ms${result.cacheHit ? ' (cached)' : ''} — ` +
        `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm, ` +
        `${mesh.triangleCount.toLocaleString()} triangles.`;
      if (!params.omitLargeMesh || result.data.byteLength <= MAX_INLINE_MESH_BYTES) {
        dataText = offStr;
      } else {
        deferredMeshId = cacheDeferredAsset({ mode: '3d', format: 'off', dataText: offStr });
      }
    } else if (actualFormat === 'svg') {
      const svgStr = Buffer.from(result.data).toString('utf8');
      fullDataText = svgStr;
      if (!params.omitLargeMesh || result.data.byteLength <= MAX_INLINE_MESH_BYTES) {
        dataText = svgStr;
      } else {
        deferredMeshId = cacheDeferredAsset({ mode: '2d', format: 'svg', dataText: svgStr });
      }
    } else {
      dataBase64 = Buffer.from(result.data).toString('base64');
    }

    const warnCount = result.logs.filter((l) => l.severity === 'warning').length;
    if (warnCount > 0) {
      summary += ` (${warnCount} warning${warnCount === 1 ? '' : 's'})`;
    }

    const structuredContent: Record<string, unknown> = {
      ok: true,
      mode,
      format: actualFormat,
      displayName,
      sourceCode,
      projectId,
      parameters,
      overrides,
      bounds,
      triangleCount,
      logs: result.logs,
      durationMs,
      cacheHit: result.cacheHit,
      depsSha256: result.depsSha256,
      dataText,
      dataBase64,
      meshDeferred: (actualFormat === 'off' || actualFormat === 'svg') && dataText === undefined,
      deferredMeshId,
    };

    if (
      (params.writeHtmlPreview || params.outputHtmlPath) &&
      (actualFormat === 'off' || actualFormat === 'svg') &&
      fullDataText
    ) {
      try {
        const previewHtmlPath = writeStandalonePreviewHtml(
          {
            ...structuredContent,
            dataText: fullDataText,
            meshDeferred: false,
            deferredMeshId: undefined,
          },
          displayName,
          params.outputHtmlPath
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        summary += `\n(Warning: could not write standalone HTML preview: ${msg})`;
      }
    }

    return {
      isError: false,
      content: [{ type: 'text', text: summary }],
      structuredContent,
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const errText = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `OpenSCAD render error (${durationMs} ms): ${errText}` }],
      structuredContent: {
        ok: false,
        error: errText,
        displayName,
        sourceCode,
        projectId,
        parameters: [],
        overrides,
        logs: [{ severity: 'error' as const, message: errText }],
        durationMs,
      },
    };
  }
}

function getViewerHtml(): string {
  return readFileSync(join(getServerDir(), 'viewer.html'), 'utf8');
}

function escapeJsonForScriptTag(json: string): string {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function writeStandalonePreviewHtml(
  payload: Record<string, unknown>,
  displayName: string,
  requestedPath?: string
): string {
  let targetPath: string;
  if (requestedPath && requestedPath.trim()) {
    targetPath = resolve(requestedPath.trim());
  } else {
    const safeStem =
      basename(displayName)
        .replace(/\.scad$/i, '')
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^\.+/, '') || 'model';
    const previewDir = join(tmpdir(), 'openscad-preview');
    targetPath = join(previewDir, `${safeStem}.preview.html`);
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const template = getViewerHtml();
  const safeJson = escapeJsonForScriptTag(JSON.stringify(payload));
  const preloadTag = `<script>window.__OPENSCAD_PRELOADED_PAYLOAD__ = ${safeJson};</script>`;
  const html = template.includes('<!--OPENSCAD_PRELOAD-->')
    ? template.replace('<!--OPENSCAD_PRELOAD-->', preloadTag)
    : template.replace('</body>', `${preloadTag}\n</body>`);
  writeFileSync(targetPath, html, 'utf8');
  return targetPath;
}

function readFileAtGitRefNode(
  absFilePath: string,
  ref = 'HEAD'
): { ok: true; content: string; ref: string } | { ok: false; reason: string } {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return { ok: false, reason: `Invalid Git ref: "${safeRef}"` };
  }
  const realFile = realpathSync(absFilePath);
  const fileDir = dirname(realFile);
  let repoRoot: string;
  try {
    repoRoot = realpathSync(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: fileDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    );
  } catch {
    return { ok: false, reason: 'This .scad file is not inside a Git repository.' };
  }

  const relPosix = relative(repoRoot, realFile).replace(/\\/g, '/');
  if (!relPosix || relPosix.startsWith('..')) {
    return { ok: false, reason: 'File path could not be resolved inside the Git repository.' };
  }

  try {
    const content = execFileSync('git', ['show', `${safeRef}:${relPosix}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, content, ref: safeRef };
  } catch {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${safeRef}.`,
    };
  }
}

async function evaluateScadDiff(params: {
  filePath?: string;
  projectId?: string;
  ref?: string;
  beforeCode?: string;
  afterCode?: string;
  displayName?: string;
  backend?: RenderBackend;
  overrides?: Record<string, CustomizerOverrideValue>;
  omitLargeMesh?: boolean;
  writeHtmlPreview?: boolean;
  outputHtmlPath?: string;
  requestKey?: string;
  supersedeKey?: string;
  timeoutMs?: number;
  rpcRequestId?: string | number;
}) {
  const start = performance.now();
  const backend: RenderBackend = params.backend === 'cgal' ? 'cgal' : 'manifold';
  const overrides = params.overrides ?? {};
  const requestedRef = params.ref?.trim() || 'HEAD';

  let entryFile = 'main.scad';
  let displayName = params.displayName || 'model.scad';
  let currentSource = '';
  let headSource = '';
  let currentFiles: WorkspaceFilePayload[] = [];
  let headFiles: WorkspaceFilePayload[] = [];
  let projectId: string | undefined = params.projectId;
  let headRef = requestedRef;

  try {
    const resolvedFilePath =
      params.filePath ?? (projectId ? authorizedProjects.get(projectId) : undefined);

    if (projectId && !resolvedFilePath) {
      throw new Error(`Unknown or expired projectId: "${projectId}"`);
    }

    if (resolvedFilePath) {
      const bundle = collectLocalFileBundle(resolvedFilePath);
      entryFile = bundle.entryFile;
      currentSource = bundle.sourceCode;
      currentFiles = bundle.files;
      displayName = params.displayName || entryFile;
      projectId = registerAuthorizedProject(bundle.absEntry);

      const gitRes = readFileAtGitRefNode(bundle.absEntry, requestedRef);
      if (!gitRes.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: `OpenSCAD Diff unavailable: ${gitRes.reason}` }],
          structuredContent: {
            ok: false,
            isDiff: true,
            error: gitRes.reason,
            displayName,
            projectId,
            logs: [{ severity: 'info' as const, message: gitRes.reason }],
            durationMs: Math.round(performance.now() - start),
          },
        };
      }
      headRef = gitRes.ref;
      headSource = gitRes.content;
      headFiles = bundle.files.map((f) =>
        f.path === entryFile ? { ...f, content: headSource, encoding: 'utf8' as const } : f
      );
    } else if (typeof params.beforeCode === 'string' && typeof params.afterCode === 'string') {
      headRef = params.ref?.trim() || 'Before';
      currentSource = params.afterCode;
      headSource = params.beforeCode;
      currentFiles = [{ path: entryFile, content: currentSource, encoding: 'utf8' }];
      headFiles = [{ path: entryFile, content: headSource, encoding: 'utf8' }];
    } else {
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: 'No OpenSCAD file or before/after snippets provided for visual diff.',
          },
        ],
        structuredContent: {
          ok: true,
          empty: true,
          displayName: 'OpenSCAD Preview',
          logs: [],
          durationMs: 0,
        },
      };
    }

    const baseArgs = [`--backend=${backend}`];
    for (const [k, v] of Object.entries(overrides)) {
      if (VALID_DEFINE_KEY.test(k)) {
        baseArgs.push('-D', `${k}=${formatOpenScadValue(v)}`);
      }
    }

    const currentRender = await runOpenScad({
      files: currentFiles,
      entryFile,
      backend,
      args: [...baseArgs],
      overrides,
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    if (!currentRender.ok || !currentRender.data) {
      const errText =
        currentRender.error ||
        currentRender.logs.find((l) => l.severity === 'error')?.message ||
        'Working tree OpenSCAD model failed to produce 3D geometry.';
      return {
        isError: !currentRender.cancelled,
        content: [
          {
            type: 'text',
            text: currentRender.cancelled
              ? `OpenSCAD diff cancelled: ${errText}`
              : `OpenSCAD diff failed (Working tree): ${errText}`,
          },
        ],
        structuredContent: {
          ok: false,
          isDiff: true,
          cancelled: Boolean(currentRender.cancelled),
          superseded: Boolean(currentRender.superseded),
          timedOut: Boolean(currentRender.timedOut),
          error: errText,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: currentRender.logs,
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    const headRender = await runOpenScad({
      files: headFiles,
      entryFile,
      backend,
      args: [...baseArgs],
      overrides,
      outputs: [{ path: '/out/model.off', exportFormat: 'off' }],
      timeoutMs: params.timeoutMs,
      supersedeKey: params.supersedeKey,
      requestKey: params.requestKey,
      rpcRequestId: params.rpcRequestId,
    });
    if (!headRender.ok || !headRender.data) {
      const errText =
        headRender.error ||
        headRender.logs.find((l) => l.severity === 'error')?.message ||
        `Git ${headRef} OpenSCAD model failed to produce 3D geometry.`;
      return {
        isError: !headRender.cancelled,
        content: [
          {
            type: 'text',
            text: headRender.cancelled
              ? `OpenSCAD diff cancelled: ${errText}`
              : `OpenSCAD diff failed (${headRef}): ${errText}`,
          },
        ],
        structuredContent: {
          ok: false,
          isDiff: true,
          cancelled: Boolean(headRender.cancelled),
          superseded: Boolean(headRender.superseded),
          timedOut: Boolean(headRender.timedOut),
          error: errText,
          displayName,
          sourceCode: currentSource,
          projectId,
          logs: [...currentRender.logs, ...headRender.logs],
          durationMs: Math.round(performance.now() - start),
        },
      };
    }

    const durationMs = Math.round(performance.now() - start);
    const currentOffStr = Buffer.from(currentRender.data).toString('utf8');
    const headOffStr = Buffer.from(headRender.data).toString('utf8');
    const currentMesh = parseOffMesh(currentOffStr);
    const headMesh = parseOffMesh(headOffStr);
    const diffStats = computeDiffStats(currentMesh, headMesh);
    const combinedLogs = [...currentRender.logs, ...headRender.logs];
    const parameters = parseCustomizerParameters(currentSource);

    const combinedBytes = currentRender.data.byteLength + headRender.data.byteLength;
    let dataText: string | undefined;
    let headDataText: string | undefined;
    let deferredMeshId: string | undefined;
    let deferredHeadMeshId: string | undefined;

    if (!params.omitLargeMesh || combinedBytes <= MAX_INLINE_MESH_BYTES) {
      dataText = currentOffStr;
      headDataText = headOffStr;
    } else {
      deferredMeshId = cacheDeferredAsset({ mode: '3d', format: 'off', dataText: currentOffStr });
      deferredHeadMeshId = cacheDeferredAsset({ mode: '3d', format: 'off', dataText: headOffStr });
    }

    const [cx, cy, cz] = diffStats.currentSize;
    const [dx, dy, dz] = diffStats.deltaSize;
    const allCached = currentRender.cacheHit && headRender.cacheHit;
    let summary =
      `Visual 3D Diff for ${displayName} vs ${headRef} (${durationMs} ms${allCached ? ', cached' : ''}) — ` +
      `Working: ${cx.toFixed(1)} × ${cy.toFixed(1)} × ${cz.toFixed(1)} mm (${diffStats.currentTriangles.toLocaleString()} tris), ` +
      `Δsize (${formatSignedDelta(dx)}, ${formatSignedDelta(dy)}, ${formatSignedDelta(dz)}) mm, ` +
      `Δtris ${formatSignedDelta(diffStats.deltaTriangles, 0)}. ` +
      `Green = Working, Red = ${headRef}.`;

    const structuredContent: Record<string, unknown> = {
      ok: true,
      isDiff: true,
      headRef,
      mode: '3d',
      format: 'off',
      displayName,
      sourceCode: currentSource,
      projectId,
      parameters,
      overrides,
      bounds: diffStats.combinedBounds,
      triangleCount: diffStats.currentTriangles,
      diffStats,
      logs: combinedLogs,
      durationMs,
      cacheHit: allCached,
      headCacheHit: headRender.cacheHit,
      depsSha256: currentRender.depsSha256,
      headDepsSha256: headRender.depsSha256,
      dataText,
      headDataText,
      meshDeferred: dataText === undefined,
      deferredMeshId,
      headMeshDeferred: headDataText === undefined,
      deferredHeadMeshId,
    };

    if (params.writeHtmlPreview || params.outputHtmlPath) {
      try {
        const previewHtmlPath = writeStandalonePreviewHtml(
          {
            ...structuredContent,
            dataText: currentOffStr,
            headDataText: headOffStr,
            meshDeferred: false,
            deferredMeshId: undefined,
            headMeshDeferred: false,
            deferredHeadMeshId: undefined,
          },
          `${displayName}.diff`,
          params.outputHtmlPath
        );
        structuredContent.previewHtmlPath = previewHtmlPath;
        summary += `\nStandalone interactive diff preview HTML: ${previewHtmlPath}`;
      } catch (htmlErr) {
        const msg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        summary += `\n(Warning: could not write standalone HTML diff preview: ${msg})`;
      }
    }

    return {
      isError: false,
      content: [{ type: 'text', text: summary }],
      structuredContent,
    };
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const errText = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `OpenSCAD diff error (${durationMs} ms): ${errText}` }],
      structuredContent: {
        ok: false,
        isDiff: true,
        error: errText,
        displayName,
        projectId,
        logs: [{ severity: 'error' as const, message: errText }],
        durationMs,
      },
    };
  }
}

const TOOLS = [
  {
    name: 'preview_openscad',
    description:
      'Render an OpenSCAD (.scad) file or inline code snippet using OpenSCAD WASM (Manifold backend) and display an interactive 3D/2D preview in the Antigravity side panel (or generate a standalone HTML preview in non-UI CLI clients).',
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
        outputHtmlPath: {
          type: 'string',
          description:
            'Optional path to write a self-contained interactive HTML 3D/2D preview file. Automatically written to a temporary directory in non-UI clients (such as Antigravity CLI).',
        },
        timeoutMs: {
          type: 'number',
          description:
            'Optional render timeout override in milliseconds (defaults to OPENSCAD_RENDER_TIMEOUT_MS or 30000).',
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
    name: 'diff_openscad',
    description:
      'Render a visual 3D geometry diff overlay comparing a working-tree .scad file against a Git ref (default: HEAD), or comparing inline beforeCode and afterCode snippets, with Working shown in green and Before/HEAD in translucent red.',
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
          description: 'Optional render timeout override in milliseconds.',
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
    description:
      'App-only helper tool for rendering, cancelling renders, or saving annotated PNG snapshots from the MCP App viewer.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['render', 'cancel', 'save_snapshot'] },
        code: { type: 'string' },
        projectId: { type: 'string' },
        displayName: { type: 'string' },
        backend: { type: 'string', enum: ['manifold', 'cgal'] },
        overrides: { type: 'object' },
        exportFormat: { type: 'string', enum: ['off', 'stl', '3mf', 'svg'] },
        deferredMeshId: { type: 'string' },
        pngBase64: {
          type: 'string',
          description: 'Base64-encoded PNG image (<= 1 MiB) when action is save_snapshot.',
        },
        requestKey: { type: 'string' },
        supersedeKey: { type: 'string' },
        timeoutMs: { type: 'number' },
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

  if (method === 'notifications/cancelled') {
    const targetId = params?.requestId;
    if (typeof targetId === 'string' || typeof targetId === 'number') {
      wasmPool?.cancelByRpcId(targetId);
    }
    return;
  }

  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientCaps = params?.capabilities as
          | { extensions?: Record<string, unknown> }
          | undefined;
        clientSupportsUi = Boolean(clientCaps?.extensions?.['io.modelcontextprotocol/ui']);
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
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: [],
                      resourceDomains: [],
                    },
                  },
                },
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
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: [],
                      resourceDomains: [],
                    },
                  },
                },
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

        if (toolName === 'render_scad' && args.action === 'cancel') {
          const reqKey = typeof args.requestKey === 'string' ? args.requestKey : undefined;
          const cancelledCount = wasmPool ? wasmPool.cancel(reqKey) : 0;
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              isError: false,
              content: [
                {
                  type: 'text',
                  text:
                    cancelledCount > 0
                      ? 'Cancelled active OpenSCAD render.'
                      : 'No active OpenSCAD render to cancel.',
                },
              ],
              structuredContent: {
                ok: true,
                cancelled: cancelledCount > 0,
                cancelledCount,
              },
            },
          });
          return;
        }

        if (toolName === 'render_scad' && args.action === 'save_snapshot') {
          try {
            if (typeof args.pngBase64 !== 'string') {
              throw new Error('Missing required pngBase64 string for save_snapshot.');
            }
            const projPath =
              typeof args.projectId === 'string'
                ? authorizedProjects.get(args.projectId)
                : undefined;
            const snapDisplayName =
              typeof args.displayName === 'string' && args.displayName.trim()
                ? args.displayName.trim()
                : projPath
                  ? basename(projPath)
                  : 'model.scad';

            const saved = saveSnapshotPng({
              pngBase64: args.pngBase64,
              displayName: snapDisplayName,
            });
            sendJsonRpc({
              jsonrpc: '2.0',
              id,
              result: {
                isError: false,
                content: [
                  {
                    type: 'text',
                    text: `Saved annotated PNG snapshot (${saved.width}×${saved.height}, ${saved.bytes} bytes): ${saved.path}`,
                  },
                ],
                structuredContent: {
                  ok: true,
                  snapshotPath: saved.path,
                  width: saved.width,
                  height: saved.height,
                  bytes: saved.bytes,
                  prunedCount: saved.prunedCount,
                },
              },
            });
          } catch (snapErr) {
            const errMsg = snapErr instanceof Error ? snapErr.message : String(snapErr);
            sendJsonRpc({
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `Failed to save snapshot: ${errMsg}` }],
                structuredContent: {
                  ok: false,
                  error: errMsg,
                },
              },
            });
          }
          return;
        }

        if (toolName === 'render_scad' && typeof args.deferredMeshId === 'string') {
          const cached = deferredMeshCache.get(args.deferredMeshId);
          if (cached) {
            sendJsonRpc({
              jsonrpc: '2.0',
              id,
              result: {
                isError: false,
                content: [{ type: 'text', text: 'Loaded cached geometry.' }],
                structuredContent: {
                  ok: true,
                  mode: cached.mode,
                  format: cached.format,
                  dataText: cached.dataText,
                },
              },
            });
            return;
          }
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Deferred mesh expired; re-render required.' }],
              structuredContent: {
                ok: false,
                error: 'Deferred mesh expired',
              },
            },
          });
          return;
        }

        if (toolName === 'preview_openscad' || toolName === 'render_scad') {
          const evalResult = await evaluateScad({
            code: typeof args.code === 'string' ? args.code : undefined,
            // Only model-facing preview_openscad may supply a raw filePath; iframe render_scad uses opaque projectId
            filePath:
              toolName === 'preview_openscad' && typeof args.filePath === 'string'
                ? args.filePath
                : undefined,
            projectId:
              toolName === 'render_scad' && typeof args.projectId === 'string'
                ? args.projectId
                : undefined,
            displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
            backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
            overrides: sanitizeOverrides(args.overrides),
            exportFormat:
              args.exportFormat === 'stl' ||
              args.exportFormat === 'off' ||
              args.exportFormat === '3mf' ||
              args.exportFormat === 'svg'
                ? args.exportFormat
                : undefined,
            omitLargeMesh: toolName === 'preview_openscad',
            writeHtmlPreview: toolName === 'preview_openscad' && !clientSupportsUi,
            outputHtmlPath:
              toolName === 'preview_openscad' && typeof args.outputHtmlPath === 'string'
                ? args.outputHtmlPath
                : undefined,
            requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
            supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            rpcRequestId: id,
          });
          sendJsonRpc({ jsonrpc: '2.0', id, result: evalResult });
          return;
        }

        if (toolName === 'diff_openscad') {
          const diffResult = await evaluateScadDiff({
            filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
            projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            beforeCode: typeof args.beforeCode === 'string' ? args.beforeCode : undefined,
            afterCode: typeof args.afterCode === 'string' ? args.afterCode : undefined,
            displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
            backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
            overrides: sanitizeOverrides(args.overrides),
            omitLargeMesh: true,
            writeHtmlPreview: !clientSupportsUi,
            outputHtmlPath:
              typeof args.outputHtmlPath === 'string' ? args.outputHtmlPath : undefined,
            requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
            supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            rpcRequestId: id,
          });
          sendJsonRpc({ jsonrpc: '2.0', id, result: diffResult });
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

let shuttingDown = false;
function shutdownAndExit(code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const cleanup = wasmPool ? wasmPool.dispose() : Promise.resolve();
  void cleanup.finally(() => process.exit(code));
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
rl.on('close', () => {
  shutdownAndExit(0);
});
process.on('SIGINT', () => shutdownAndExit(0));
process.on('SIGTERM', () => shutdownAndExit(0));
