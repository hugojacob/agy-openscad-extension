// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import {
  extractOpenScadViewName,
  sanitizeExportFilenameToken,
} from '../shared/openscadParser.ts';
import type { BoundingBox, RenderBackend, WorkspaceFilePayload } from '../shared/protocol.ts';
import { ensureOwnedPrivateDirSync } from './atomicFs.ts';
import { resolveGitWorkspaceRootAsync } from './gitSource.ts';
import { computeModelKey, type IterationStore } from './iterationStore.ts';
import {
  resolveContainedTargetPath,
  serverAssertNoSymlinkBelowRoot,
  writeFileAtomicSafeAsync,
} from './pathSecurity.ts';
import {
  getDefaultServerContext,
  type ProgressReporter,
  type ServerContext,
} from './serverContext.ts';
import type { CustomizerOverrideValue } from './wasmEngine.ts';
import {
  getIterationStore,
  runOpenScad,
  serverBuildDefineArgs,
  serverWithRuntimeLogs,
} from './wasmRuntime.ts';
import {
  collectExternalLibraryFilesAsync,
  collectWorkspaceProjectBundleAsync,
} from './workspaceDeps.ts';

export type ServerExportFormat =
  | 'stl'
  | 'binstl'
  | 'asciistl'
  | '3mf'
  | 'obj'
  | 'off'
  | 'svg'
  | 'dxf'
  | 'csg';

export interface ServerExportFormatMeta {
  readonly ext: string;
  readonly flag: string;
  readonly label: string;
  readonly is2dOnly?: boolean;
}

export const SERVER_EXPORT_FORMAT_META: Record<ServerExportFormat, ServerExportFormatMeta> = {
  stl: { ext: '.stl', flag: 'binstl', label: 'Binary STL' },
  binstl: { ext: '.stl', flag: 'binstl', label: 'Binary STL' },
  asciistl: { ext: '.stl', flag: 'asciistl', label: 'ASCII STL' },
  '3mf': { ext: '.3mf', flag: '3mf', label: '3MF' },
  obj: { ext: '.obj', flag: 'obj', label: 'OBJ' },
  off: { ext: '.off', flag: 'off', label: 'OFF' },
  svg: { ext: '.svg', flag: 'svg', label: 'SVG', is2dOnly: true },
  dxf: { ext: '.dxf', flag: 'dxf', label: 'DXF', is2dOnly: true },
  csg: { ext: '.csg', flag: 'csg', label: 'CSG' },
};

const SERVER_EXPORT_3MF_UNITS = new Set([
  'micron',
  'millimeter',
  'centimeter',
  'meter',
  'inch',
  'foot',
]);
const SERVER_EXPORT_3MF_COLOR_MODES = new Set(['model', 'none', 'selected-only']);
const SERVER_EXPORT_3MF_MATERIAL_TYPES = new Set(['color', 'basematerial']);
const SERVER_EXPORT_SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{2,32}|none)$/;

export interface ServerParsedSummaryGeometry {
  bounds: BoundingBox | null;
  dimensions: number | null;
  facets: number | null;
  contours: number | null;
  simple: boolean | null;
  convex: boolean | null;
}

export function serverParseExportFormat(raw: unknown): ServerExportFormat | null {
  if (raw === undefined || raw === null || raw === '') {
    return 'stl';
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toLowerCase().replace(/^\./, '');
  if (Object.prototype.hasOwnProperty.call(SERVER_EXPORT_FORMAT_META, normalized)) {
    return normalized as ServerExportFormat;
  }
  return null;
}

function serverExportSanitizeOptionValue(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f=]/g, '')
    .trim()
    .slice(0, 256);
  return cleaned.length > 0 ? cleaned : null;
}

export function serverExportBuildOptionArgs(
  format: ServerExportFormat,
  rawOptions: unknown
): string[] {
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    return [];
  }
  const opts = rawOptions as Record<string, unknown>;
  const args: string[] = [];
  if (format === '3mf') {
    const unit = typeof opts.unit === 'string' ? opts.unit.trim().toLowerCase() : '';
    if (SERVER_EXPORT_3MF_UNITS.has(unit)) {
      args.push('-O', `export-3mf/unit=${unit}`);
    }
    const colorMode = typeof opts.colorMode === 'string' ? opts.colorMode.trim().toLowerCase() : '';
    if (SERVER_EXPORT_3MF_COLOR_MODES.has(colorMode)) {
      args.push('-O', `export-3mf/color-mode=${colorMode}`);
    }
    const matType =
      typeof opts.materialType === 'string' ? opts.materialType.trim().toLowerCase() : '';
    if (SERVER_EXPORT_3MF_MATERIAL_TYPES.has(matType)) {
      args.push('-O', `export-3mf/material-type=${matType}`);
    }
    if (typeof opts.decimalPrecision === 'number' && Number.isFinite(opts.decimalPrecision)) {
      const prec = Math.max(1, Math.min(16, Math.round(opts.decimalPrecision)));
      args.push('-O', `export-3mf/decimal-precision=${prec}`);
    }
    if (typeof opts.addMetaData === 'boolean') {
      args.push('-O', `export-3mf/add-meta-data=${opts.addMetaData ? 'true' : 'false'}`);
    }
    const title = serverExportSanitizeOptionValue(opts.title);
    if (title) args.push('-O', `export-3mf/meta-data-title=${title}`);
    const designer = serverExportSanitizeOptionValue(opts.designer);
    if (designer) args.push('-O', `export-3mf/meta-data-designer=${designer}`);
    const desc = serverExportSanitizeOptionValue(opts.description);
    if (desc) args.push('-O', `export-3mf/meta-data-description=${desc}`);
  } else if (format === 'svg') {
    if (typeof opts.fill === 'boolean') {
      args.push('-O', `export-svg/fill=${opts.fill ? 'true' : 'false'}`);
    }
    if (typeof opts.fillColor === 'string' && SERVER_EXPORT_SAFE_COLOR_RE.test(opts.fillColor.trim())) {
      args.push('-O', `export-svg/fill-color=${opts.fillColor.trim()}`);
    }
    if (typeof opts.stroke === 'boolean') {
      args.push('-O', `export-svg/stroke=${opts.stroke ? 'true' : 'false'}`);
    }
    if (
      typeof opts.strokeColor === 'string' &&
      SERVER_EXPORT_SAFE_COLOR_RE.test(opts.strokeColor.trim())
    ) {
      args.push('-O', `export-svg/stroke-color=${opts.strokeColor.trim()}`);
    }
    if (typeof opts.strokeWidth === 'number' && Number.isFinite(opts.strokeWidth) && opts.strokeWidth > 0) {
      const sw = Math.min(100, Math.max(0.01, opts.strokeWidth));
      args.push('-O', `export-svg/stroke-width=${sw}`);
    }
  }
  return args;
}

export function serverResolveExportInlineRoot(): string {
  const pluginData =
    process.env.PLUGIN_DATA?.trim() || process.env.OPENSCAD_PLUGIN_DATA?.trim() || '';
  const rawDir = pluginData ? join(resolve(pluginData), 'exports') : join(tmpdir(), 'openscad-exports');
  ensureOwnedPrivateDirSync(rawDir, 'exports directory');
  return realpathSync(rawDir);
}

export function serverNormalizeExportVersionLabel(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'v1';
  if (trimmed.toLowerCase() === 'git_head' || trimmed.toUpperCase() === 'HEAD') {
    return 'HEAD';
  }
  if (/^\d+$/.test(trimmed)) {
    return `v${trimmed}`;
  }
  if (/^[vV]\d+$/.test(trimmed)) {
    return `v${trimmed.slice(1)}`;
  }
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'v1';
}

export function serverResolveExportVersionLabel(params: {
  realEntryFile?: string;
  displayName: string;
  explicitVersion?: string;
  store?: IterationStore;
}): string {
  if (params.explicitVersion && params.explicitVersion.trim()) {
    return serverNormalizeExportVersionLabel(params.explicitVersion);
  }
  const identity = computeModelKey({
    filePath: params.realEntryFile,
    displayName: params.displayName,
  });
  const iters = (params.store ?? getIterationStore()).listIterations(identity.modelKey);
  if (iters.length > 0) {
    return serverNormalizeExportVersionLabel(iters[iters.length - 1].label);
  }
  return 'v1';
}

export async function serverResolveExportVersionLabelAsync(params: {
  realEntryFile?: string;
  displayName: string;
  explicitVersion?: string;
  store?: IterationStore;
}): Promise<string> {
  if (params.explicitVersion && params.explicitVersion.trim()) {
    return serverNormalizeExportVersionLabel(params.explicitVersion);
  }
  const identity = computeModelKey({
    filePath: params.realEntryFile,
    displayName: params.displayName,
  });
  const iters = await (params.store ?? getIterationStore()).listIterationsAsync(identity.modelKey);
  if (iters.length > 0) {
    return serverNormalizeExportVersionLabel(iters[iters.length - 1].label);
  }
  return 'v1';
}

export function serverFormatExportTimestamp(date: Date): string {
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const yyyy = String(date.getFullYear()).padStart(4, '0');
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${min}${ss}`;
}

function serverPickUniqueTimestampedExportPath(
  canonicalTarget: string,
  matchedRealRoot: string
): string {
  const dir = dirname(canonicalTarget);
  const ext = extname(canonicalTarget);
  const stem = basename(canonicalTarget, ext);
  const baseMs = Date.now();
  for (let offset = 0; offset < 1000; offset++) {
    const stamp = serverFormatExportTimestamp(new Date(baseMs + offset * 1000));
    const candidate = join(dir, `${stem}_${stamp}${ext}`);
    try {
      lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        serverAssertNoSymlinkBelowRoot(candidate, matchedRealRoot, 'export');
        return candidate;
      }
      throw err;
    }
  }
  throw new Error(
    `Could not allocate a unique timestamped export filename for "${canonicalTarget}".`
  );
}

export function serverResolveExistingExportTarget(
  canonicalTarget: string,
  matchedRealRoot: string,
  overwrite: boolean
): string {
  try {
    const existingSt = lstatSync(canonicalTarget);
    if (existingSt.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink with export: "${canonicalTarget}"`);
    }
    if (!existingSt.isFile()) {
      throw new Error(`Refusing to overwrite non-file path with export: "${canonicalTarget}"`);
    }
    if (!overwrite) {
      return serverPickUniqueTimestampedExportPath(canonicalTarget, matchedRealRoot);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }
  return canonicalTarget;
}

export async function serverResolveSafeExportPath(params: {
  displayName: string;
  formatMeta: ServerExportFormatMeta;
  requestedPath?: string;
  realEntryFile?: string;
  versionLabel?: string;
  viewName?: string;
  overwrite: boolean;
}): Promise<{ targetPath: string; matchedRealRoot: string }> {
  const realInlineRoot = serverResolveExportInlineRoot();
  const realWorkspaceRoot = params.realEntryFile
    ? await resolveGitWorkspaceRootAsync(params.realEntryFile)
    : undefined;
  const defaultBaseDir = params.realEntryFile ? dirname(params.realEntryFile) : realInlineRoot;

  const allowedRealRoots: string[] = [realInlineRoot];
  if (realWorkspaceRoot && !allowedRealRoots.includes(realWorkspaceRoot)) {
    allowedRealRoots.unshift(realWorkspaceRoot);
  }

  let candidateRaw: string;
  if (params.requestedPath !== undefined) {
    const trimmed = params.requestedPath.trim();
    if (!trimmed) {
      throw new Error('outputPath must be a non-empty path.');
    }
    if (trimmed.includes('\0')) {
      throw new Error('outputPath must not contain null bytes.');
    }
    if (/[\\/]$/.test(trimmed)) {
      throw new Error(`outputPath must point to a ${params.formatMeta.ext} file, not a directory.`);
    }
    candidateRaw = isAbsolute(trimmed) ? resolve(trimmed) : resolve(defaultBaseDir, trimmed);
    const ext = extname(candidateRaw).toLowerCase();
    if (ext !== params.formatMeta.ext) {
      throw new Error(
        `outputPath extension "${ext || '(none)'}" does not match requested format (${params.formatMeta.label} requires "${params.formatMeta.ext}").`
      );
    }
  } else {
    const safeStem =
      basename(params.displayName)
        .replace(/\.scad$/i, '')
        .replace(/[^A-Za-z0-9._-]+/g, '_')
        .replace(/^\.+/, '') || 'model';
    const safeVersion = serverNormalizeExportVersionLabel(params.versionLabel);
    const versionSuffix = safeStem.toLowerCase().endsWith(`_${safeVersion.toLowerCase()}`)
      ? ''
      : `_${safeVersion}`;
    const safeView = sanitizeExportFilenameToken(params.viewName);
    const viewSuffix =
      safeView && !safeStem.toLowerCase().endsWith(`_${safeView.toLowerCase()}`)
        ? `_${safeView}`
        : '';
    candidateRaw = join(
      defaultBaseDir,
      `${safeStem}${versionSuffix}${viewSuffix}${params.formatMeta.ext}`
    );
  }

  const outsideErrorMessage = realWorkspaceRoot
    ? `Refusing to write export outside the authorized workspace (${realWorkspaceRoot}) or exports directory (${realInlineRoot}): "${params.requestedPath ?? candidateRaw}"`
    : `Refusing to write inline export outside the plugin exports directory (${realInlineRoot}): "${params.requestedPath ?? candidateRaw}"`;

  const { canonicalTarget, matchedRealRoot } = resolveContainedTargetPath({
    candidateRaw,
    allowedRealRoots,
    label: 'export',
    outsideErrorMessage,
  });

  const resolvedTarget = serverResolveExistingExportTarget(
    canonicalTarget,
    matchedRealRoot,
    params.overwrite
  );

  return { targetPath: resolvedTarget, matchedRealRoot };
}

export function serverFormatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function serverParseSummaryGeometry(summaryJson?: string): ServerParsedSummaryGeometry {
  const empty: ServerParsedSummaryGeometry = {
    bounds: null,
    dimensions: null,
    facets: null,
    contours: null,
    simple: null,
    convex: null,
  };
  if (!summaryJson) return empty;
  try {
    const parsed = JSON.parse(summaryJson) as {
      geometry?: {
        dimensions?: unknown;
        facets?: unknown;
        contours?: unknown;
        simple?: unknown;
        convex?: unknown;
        bounding_box?: {
          min?: unknown;
          max?: unknown;
          size?: unknown;
        };
      };
    };
    const geom = parsed.geometry;
    if (!geom || typeof geom !== 'object') return empty;
    let bounds: BoundingBox | null = null;
    const bb = geom.bounding_box;
    if (
      bb &&
      Array.isArray(bb.min) &&
      Array.isArray(bb.max) &&
      Array.isArray(bb.size) &&
      bb.min.length >= 2 &&
      bb.max.length >= 2 &&
      bb.size.length >= 2
    ) {
      const minX = Number(bb.min[0]);
      const minY = Number(bb.min[1]);
      const minZ = bb.min.length >= 3 ? Number(bb.min[2]) : 0;
      const maxX = Number(bb.max[0]);
      const maxY = Number(bb.max[1]);
      const maxZ = bb.max.length >= 3 ? Number(bb.max[2]) : 0;
      const sizeX = Number(bb.size[0]);
      const sizeY = Number(bb.size[1]);
      const sizeZ = bb.size.length >= 3 ? Number(bb.size[2]) : 0;
      if (
        Number.isFinite(minX) &&
        Number.isFinite(minY) &&
        Number.isFinite(minZ) &&
        Number.isFinite(maxX) &&
        Number.isFinite(maxY) &&
        Number.isFinite(maxZ) &&
        Number.isFinite(sizeX) &&
        Number.isFinite(sizeY) &&
        Number.isFinite(sizeZ)
      ) {
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const radius = Math.hypot(sizeX, sizeY, sizeZ) * 0.5;
        bounds = {
          min: [minX, minY, minZ],
          max: [maxX, maxY, maxZ],
          size: [sizeX, sizeY, sizeZ],
          center: [cx, cy, cz],
          radius,
        };
      }
    }
    return {
      bounds,
      dimensions: typeof geom.dimensions === 'number' ? geom.dimensions : null,
      facets: typeof geom.facets === 'number' ? geom.facets : null,
      contours: typeof geom.contours === 'number' ? geom.contours : null,
      simple: typeof geom.simple === 'boolean' ? geom.simple : null,
      convex: typeof geom.convex === 'boolean' ? geom.convex : null,
    };
  } catch {
    return empty;
  }
}

export async function evaluateScadExport(params: {
  filePath?: string;
  code?: string;
  displayName?: string;
  format?: unknown;
  outputPath?: string;
  versionLabel?: string;
  overrideFiles?: { entryFile: string; files: WorkspaceFilePayload[] };
  overwrite?: boolean;
  backend: RenderBackend;
  overrides: Record<string, CustomizerOverrideValue>;
  exportOptions?: unknown;
  timeoutMs?: number;
  rpcRequestId?: string | number;
  serverContext?: ServerContext;
  onProgress?: ProgressReporter;
  registerAuthorizedProject?: boolean;
}) {
  const startTime = performance.now();
  const ctx = params.serverContext ?? getDefaultServerContext();
  const format = serverParseExportFormat(params.format);
  if (!format) {
    const supported = Object.keys(SERVER_EXPORT_FORMAT_META).join(', ');
    const msg = `Unsupported export format "${String(params.format)}". Supported OpenSCAD WASM formats: ${supported}.`;
    return {
      isError: true,
      content: [{ type: 'text', text: msg }],
      structuredContent: { ok: false, engine: 'wasm', error: msg },
    };
  }
  const meta = SERVER_EXPORT_FORMAT_META[format];

  let files: WorkspaceFilePayload[];
  let libraryFiles: WorkspaceFilePayload[] = [];
  let projectFonts: WorkspaceFilePayload[] = [];
  let entryFile: string;
  let displayName: string;
  let realEntryFile: string | undefined;

  try {
    params.onProgress?.(0, 3, `Preparing ${meta.label} export`);
    if (params.filePath && params.filePath.trim()) {
      const bundle = await collectWorkspaceProjectBundleAsync(params.filePath, {
        logger: ctx.logger,
      });
      files = params.overrideFiles ? params.overrideFiles.files : bundle.files;
      entryFile = params.overrideFiles ? params.overrideFiles.entryFile : bundle.entryFile;
      if (params.overrideFiles) {
        const extLibs = await collectExternalLibraryFilesAsync(files, bundle.workspaceRoot, {
          logger: ctx.logger,
        });
        libraryFiles = extLibs.libraryFiles;
      } else {
        libraryFiles = bundle.libraryFiles;
      }
      projectFonts = bundle.projectFonts;
      displayName = params.displayName?.trim() || basename(bundle.absEntry);
      realEntryFile = bundle.absEntry;
      if (params.registerAuthorizedProject !== false) {
        ctx.authorizedProjects.register(bundle.absEntry);
      }
    } else if (params.overrideFiles) {
      files = params.overrideFiles.files;
      entryFile = params.overrideFiles.entryFile;
      displayName = params.displayName?.trim() || 'model.scad';
      const extLibs = await collectExternalLibraryFilesAsync(
        files,
        process.env.OPENSCAD_WORKSPACE_ROOT,
        { logger: ctx.logger }
      );
      libraryFiles = extLibs.libraryFiles;
    } else if (typeof params.code === 'string' && params.code.trim().length > 0) {
      entryFile = 'model.scad';
      displayName = params.displayName?.trim() || 'model.scad';
      files = [{ path: entryFile, content: params.code, encoding: 'utf8' }];
      const extLibs = await collectExternalLibraryFilesAsync(
        files,
        process.env.OPENSCAD_WORKSPACE_ROOT,
        { logger: ctx.logger }
      );
      libraryFiles = extLibs.libraryFiles;
    } else {
      const msg =
        'export_openscad requires either filePath (a workspace .scad file) or inline code.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, engine: 'wasm', error: msg },
      };
    }

    const exportIdentity = computeModelKey({
      filePath: realEntryFile,
      displayName,
    });
    const exportStoreHandle = await ctx.resolveIterationStoreForModelAsync({
      absEntry: realEntryFile,
      modelKey: exportIdentity.modelKey,
      ensureGit: false,
    });
    const versionLabel = await serverResolveExportVersionLabelAsync({
      realEntryFile,
      displayName,
      explicitVersion: params.versionLabel,
      store: exportStoreHandle.store,
    });
    const entryPayload = files.find((f) => f.path === entryFile);
    const entrySource =
      entryPayload && typeof entryPayload.content === 'string'
        ? entryPayload.content
        : typeof params.code === 'string'
          ? params.code
          : undefined;
    const viewName = extractOpenScadViewName(entrySource, params.overrides);

    const { targetPath, matchedRealRoot } = await serverResolveSafeExportPath({
      displayName,
      formatMeta: meta,
      requestedPath: params.outputPath,
      realEntryFile,
      versionLabel,
      viewName,
      overwrite: Boolean(params.overwrite),
    });

    const args = [
      ...serverBuildDefineArgs(params.backend, params.overrides),
      ...serverExportBuildOptionArgs(format, params.exportOptions),
    ];
    const virtualOutPath = `/out/model${meta.ext}`;
    params.onProgress?.(1, 3, `Generating ${meta.label} via OpenSCAD WASM`);
    const renderRes = await runOpenScad({
      files,
      entryFile,
      backend: params.backend,
      args,
      overrides: params.overrides,
      libraryFiles,
      projectFonts,
      outputs: [{ path: virtualOutPath, exportFormat: meta.flag }],
      includeSummary: true,
      timeoutMs: params.timeoutMs,
      rpcRequestId: params.rpcRequestId,
    });
    const durationMs = Math.round(performance.now() - startTime);
    const logs = serverWithRuntimeLogs(renderRes.logs);

    if (!renderRes.ok) {
      const errSummary =
        renderRes.error ||
        logs.find((l) => l.severity === 'error')?.message ||
        `OpenSCAD WASM export failed (exit code ${renderRes.exitCode}).`;
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `OpenSCAD WASM export failed for ${displayName} (${meta.label}): ${errSummary}`,
          },
        ],
        structuredContent: {
          ok: false,
          engine: 'wasm',
          backend: params.backend,
          format,
          exportFormat: meta.flag,
          displayName,
          versionLabel,
          ...(viewName ? { viewName } : {}),
          durationMs,
          error: errSummary,
          logs,
        },
      };
    }

    const outBytes = renderRes.outputs[virtualOutPath] ?? renderRes.data;
    if (!outBytes || outBytes.byteLength === 0) {
      const msg = `OpenSCAD WASM produced an empty 0-byte ${meta.label} output for ${displayName}; nothing was written.`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: {
          ok: false,
          engine: 'wasm',
          backend: params.backend,
          format,
          exportFormat: meta.flag,
          displayName,
          versionLabel,
          ...(viewName ? { viewName } : {}),
          durationMs,
          error: msg,
          logs,
        },
      };
    }

    params.onProgress?.(2, 3, `Writing ${meta.label} atomically`);
    const finalTargetPath = serverResolveExistingExportTarget(
      targetPath,
      matchedRealRoot,
      Boolean(params.overwrite)
    );
    await writeFileAtomicSafeAsync(finalTargetPath, outBytes, {
      matchedRealRoot,
      label: 'export',
      tempPrefix: 'openscad-export',
    });
    params.onProgress?.(3, 3, `Exported ${meta.label}`);

    const geom = serverParseSummaryGeometry(renderRes.summaryJson);
    const warnings = logs.filter((l) => l.severity === 'warning').map((l) => l.message);
    const statParts: string[] = [meta.label, serverFormatByteSize(outBytes.byteLength)];
    if (geom.bounds) {
      const [sx, sy, sz] = geom.bounds.size;
      if (geom.dimensions === 2 || meta.is2dOnly) {
        statParts.push(`${sx.toFixed(1)} × ${sy.toFixed(1)} mm`);
      } else {
        statParts.push(`${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm`);
      }
    }
    if (geom.facets !== null) {
      statParts.push(`${geom.facets.toLocaleString('en-US')} facets`);
    } else if (geom.contours !== null) {
      statParts.push(`${geom.contours.toLocaleString('en-US')} contours`);
    }

    const lines = [
      `Exported ${displayName} -> ${finalTargetPath} (${statParts.join(', ')}) in ${durationMs} ms via OpenSCAD WASM (${params.backend}).`,
    ];
    if (warnings.length > 0) {
      lines.push(`Warnings (${warnings.length}): ${warnings.slice(0, 5).join(' | ')}`);
    }

    return {
      isError: false,
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        ok: true,
        engine: 'wasm',
        backend: params.backend,
        format,
        exportFormat: meta.flag,
        displayName,
        versionLabel,
        ...(viewName ? { viewName } : {}),
        outputPath: finalTargetPath,
        byteSize: outBytes.byteLength,
        durationMs,
        cacheHit: renderRes.cacheHit,
        bounds: geom.bounds,
        dimensions: geom.dimensions,
        facets: geom.facets,
        contours: geom.contours,
        simple: geom.simple,
        convex: geom.convex,
        warnings,
        logs,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `Export failed: ${msg}` }],
      structuredContent: {
        ok: false,
        engine: 'wasm',
        backend: params.backend,
        format,
        error: msg,
      },
    };
  }
}
