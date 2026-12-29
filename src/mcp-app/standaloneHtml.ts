// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import {
  STANDALONE_MAX_ITERATIONS,
  buildIterationParameterSnapshot,
  selectStandaloneTimelineEntries,
} from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type { StandaloneTimelineEntry, TimelineMetadata } from '../shared/protocol.ts';
import {
  ensureOwnedPrivateDirAsync,
  ensureOwnedPrivateDirSync,
} from './atomicFs.ts';
import {
  isValidIterationId,
  type IterationStore,
  type LoadedIterationRecord,
} from './iterationStore.ts';
import {
  resolveContainedTargetPath,
  writeFileAtomicSafe,
  writeFileAtomicSafeAsync,
} from './pathSecurity.ts';
import { getIterationStore, getServerDir } from './wasmRuntime.ts';

export const SERVER_STANDALONE_TIMELINE_MAX_MESH_BYTES = Math.floor(3.5 * 1024 * 1024); // 3.5 MiB so dual keys stay well under 10 MiB HTML cap
const SERVER_STANDALONE_HTML_MARKERS = [
  '__OPENSCAD_PRELOADED_PAYLOAD__',
] as const;
const SERVER_STANDALONE_HTML_MAX_OVERWRITE_BYTES = 12 * 1024 * 1024;

let cachedViewerHtmlPath: string | null = null;
let cachedViewerHtmlText: string | null = null;

/**
 * Reads and caches viewer.html in memory so repeated resources/read and standalone HTML
 * preview writes do not perform synchronous disk reads on every call.
 */
export function getViewerHtml(explicitPath?: string): string {
  const targetPath = explicitPath ?? join(getServerDir(), 'viewer.html');
  if (cachedViewerHtmlText !== null && cachedViewerHtmlPath === targetPath) {
    return cachedViewerHtmlText;
  }
  const html = readFileSync(targetPath, 'utf8');
  cachedViewerHtmlPath = targetPath;
  cachedViewerHtmlText = html;
  return html;
}

export function clearViewerHtmlCache(): void {
  cachedViewerHtmlPath = null;
  cachedViewerHtmlText = null;
}

export function escapeJsonForScriptTag(json: string): string {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function injectStandalonePreloadScript(template: string, payload: Record<string, unknown>): string {
  const safeJson = escapeJsonForScriptTag(JSON.stringify(payload));
  const preloadTag = `<script>window.__OPENSCAD_PRELOADED_PAYLOAD__ = ${safeJson};</script>`;
  if (template.includes('<!--OPENSCAD_PRELOAD-->')) {
    return template.replace('<!--OPENSCAD_PRELOAD-->', () => preloadTag);
  }
  if (template.includes('</body>')) {
    return template.replace('</body>', () => `${preloadTag}\n</body>`);
  }
  throw new Error(
    'Viewer HTML template is missing both <!--OPENSCAD_PRELOAD--> and </body> injection markers.'
  );
}

function resolveStandaloneCandidateRaw(
  displayName: string,
  requestedPath: string | undefined,
  realPreviewTmpRoot: string,
  realWorkspaceRoot: string | undefined
): string {
  if (requestedPath !== undefined) {
    const trimmed = requestedPath.trim();
    if (!trimmed) {
      throw new Error('outputHtmlPath must be a non-empty path.');
    }
    if (trimmed.includes('\0')) {
      throw new Error('outputHtmlPath must not contain null bytes.');
    }
    if (/[\\/]$/.test(trimmed)) {
      throw new Error('outputHtmlPath must point to an .html or .htm file, not a directory.');
    }
    const candidateRaw = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(realWorkspaceRoot ?? realPreviewTmpRoot, trimmed);
    const ext = extname(candidateRaw).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw new Error(
        `outputHtmlPath must use a .html or .htm extension (got "${ext || '(none)'}").`
      );
    }
    return candidateRaw;
  }
  const safeStem =
    basename(displayName)
      .replace(/\.scad$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^\.+/, '') || 'model';
  return join(realPreviewTmpRoot, `${safeStem}.preview.html`);
}

export function serverResolveSafeStandaloneHtmlPath(
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string
): { targetPath: string; matchedRealRoot: string } {
  const previewTmpRaw = join(tmpdir(), 'openscad-preview');
  ensureOwnedPrivateDirSync(previewTmpRaw, 'standalone HTML preview temporary directory');
  const realPreviewTmpRoot = realpathSync(previewTmpRaw);

  const allowedRealRoots: string[] = [realPreviewTmpRoot];
  let realWorkspaceRoot: string | undefined;
  if (workspaceRoot && workspaceRoot.trim()) {
    realWorkspaceRoot = realpathSync(resolve(workspaceRoot));
    if (!allowedRealRoots.includes(realWorkspaceRoot)) {
      allowedRealRoots.unshift(realWorkspaceRoot);
    }
  }

  const candidateRaw = resolveStandaloneCandidateRaw(
    displayName,
    requestedPath,
    realPreviewTmpRoot,
    realWorkspaceRoot
  );

  const outsideErrorMessage = realWorkspaceRoot
    ? `Refusing to write standalone HTML preview outside the active workspace or temporary preview directory: "${requestedPath ?? candidateRaw}"`
    : `Refusing to write standalone HTML preview outside the temporary preview directory (${realPreviewTmpRoot}): "${requestedPath ?? candidateRaw}"`;

  const { canonicalTarget, matchedRealRoot } = resolveContainedTargetPath({
    candidateRaw,
    allowedRealRoots,
    label: 'standalone HTML preview',
    outsideErrorMessage,
  });

  // Refuse to overwrite existing files that are not OpenSCAD preview HTML outputs.
  try {
    const existingSt = lstatSync(canonicalTarget);
    if (existingSt.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symlink with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (!existingSt.isFile()) {
      throw new Error(
        `Refusing to overwrite non-file path with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (existingSt.size > SERVER_STANDALONE_HTML_MAX_OVERWRITE_BYTES) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
    const existingText = readFileSync(canonicalTarget, 'utf8');
    const hasMarker = SERVER_STANDALONE_HTML_MARKERS.some((marker) =>
      existingText.includes(marker)
    );
    if (!hasMarker) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  return { targetPath: canonicalTarget, matchedRealRoot };
}

export async function serverResolveSafeStandaloneHtmlPathAsync(
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string
): Promise<{ targetPath: string; matchedRealRoot: string }> {
  const previewTmpRaw = join(tmpdir(), 'openscad-preview');
  await ensureOwnedPrivateDirAsync(previewTmpRaw, 'standalone HTML preview temporary directory');
  const realPreviewTmpRoot = await realpath(previewTmpRaw);

  const allowedRealRoots: string[] = [realPreviewTmpRoot];
  let realWorkspaceRoot: string | undefined;
  if (workspaceRoot && workspaceRoot.trim()) {
    realWorkspaceRoot = await realpath(resolve(workspaceRoot));
    if (!allowedRealRoots.includes(realWorkspaceRoot)) {
      allowedRealRoots.unshift(realWorkspaceRoot);
    }
  }

  const candidateRaw = resolveStandaloneCandidateRaw(
    displayName,
    requestedPath,
    realPreviewTmpRoot,
    realWorkspaceRoot
  );

  const outsideErrorMessage = realWorkspaceRoot
    ? `Refusing to write standalone HTML preview outside the active workspace or temporary preview directory: "${requestedPath ?? candidateRaw}"`
    : `Refusing to write standalone HTML preview outside the temporary preview directory (${realPreviewTmpRoot}): "${requestedPath ?? candidateRaw}"`;

  const { canonicalTarget, matchedRealRoot } = resolveContainedTargetPath({
    candidateRaw,
    allowedRealRoots,
    label: 'standalone HTML preview',
    outsideErrorMessage,
  });

  try {
    const existingSt = await lstat(canonicalTarget);
    if (existingSt.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symlink with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (!existingSt.isFile()) {
      throw new Error(
        `Refusing to overwrite non-file path with standalone HTML preview: "${canonicalTarget}"`
      );
    }
    if (existingSt.size > SERVER_STANDALONE_HTML_MAX_OVERWRITE_BYTES) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
    const existingText = await readFile(canonicalTarget, 'utf8');
    const hasMarker = SERVER_STANDALONE_HTML_MARKERS.some((marker) =>
      existingText.includes(marker)
    );
    if (!hasMarker) {
      throw new Error(
        `Refusing to overwrite existing file without OpenSCAD preview marker: "${canonicalTarget}"`
      );
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  return { targetPath: canonicalTarget, matchedRealRoot };
}

export function writeStandalonePreviewHtml(
  payload: Record<string, unknown>,
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string,
  getViewerHtmlFn: () => string = () => getViewerHtml()
): string {
  const { targetPath, matchedRealRoot } = serverResolveSafeStandaloneHtmlPath(
    displayName,
    requestedPath,
    workspaceRoot
  );

  const template = getViewerHtmlFn();
  const html = injectStandalonePreloadScript(template, payload);

  writeFileAtomicSafe(targetPath, html, {
    matchedRealRoot,
    label: 'standalone HTML preview',
    tempPrefix: 'openscad-html',
  });
  return targetPath;
}

export async function writeStandalonePreviewHtmlAsync(
  payload: Record<string, unknown>,
  displayName: string,
  requestedPath?: string,
  workspaceRoot?: string,
  getViewerHtmlFn: () => string = () => getViewerHtml()
): Promise<string> {
  const { targetPath, matchedRealRoot } = await serverResolveSafeStandaloneHtmlPathAsync(
    displayName,
    requestedPath,
    workspaceRoot
  );

  const template = getViewerHtmlFn();
  const html = injectStandalonePreloadScript(template, payload);

  await writeFileAtomicSafeAsync(targetPath, html, {
    matchedRealRoot,
    label: 'standalone HTML preview',
    tempPrefix: 'openscad-html',
  });
  return targetPath;
}

export function serverBuildStandaloneTimeline(params: {
  modelKey: string;
  timeline: TimelineMetadata;
  activeIds: readonly string[];
  inlineMeshes?: Record<string, string>;
  inlineSources?: Record<string, string>;
  store?: IterationStore;
}): StandaloneTimelineEntry[] {
  const store = params.store ?? getIterationStore();
  const selected = selectStandaloneTimelineEntries(
    params.timeline.iterations,
    params.activeIds,
    STANDALONE_MAX_ITERATIONS
  );

  interface HydratedSlot {
    entry: StandaloneTimelineEntry;
    candidateMesh?: string;
  }

  const slots: HydratedSlot[] = selected.map((summary) => {
    const inlineMesh =
      params.inlineMeshes && Object.hasOwn(params.inlineMeshes, summary.id)
        ? params.inlineMeshes[summary.id]
        : undefined;
    const inlineSource =
      params.inlineSources && Object.hasOwn(params.inlineSources, summary.id)
        ? params.inlineSources[summary.id]
        : undefined;

    if (summary.id === 'git_head') {
      const headParams =
        inlineSource !== undefined ? parseCustomizerParameters(inlineSource) : undefined;
      const headState = headParams
        ? buildIterationParameterSnapshot(headParams, {}).parameterState
        : summary.parameterState;
      return {
        entry: {
          ...summary,
          ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
          ...(headParams ? { parameters: headParams, overrides: {} } : {}),
          ...(headState
            ? { parameterState: headState, parameterCount: Object.keys(headState).length }
            : {}),
          hasCachedMesh: Boolean(inlineMesh),
        },
        candidateMesh: inlineMesh,
      };
    }

    if (isValidIterationId(summary.id)) {
      const loaded = store.getIteration(params.modelKey, summary.id);
      if (loaded) {
        const mesh = inlineMesh ?? loaded.dataText;
        return {
          entry: {
            ...loaded.summary,
            sourceCode: loaded.sourceCode,
            parameters: loaded.parameters,
            overrides: loaded.overrides,
            parameterState: loaded.parameterState,
            parameterCount: Object.keys(loaded.parameterState).length,
            logs: loaded.logs,
            hasCachedMesh: false,
          },
          candidateMesh: mesh,
        };
      }
    }

    return {
      entry: {
        ...summary,
        ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
        hasCachedMesh: false,
      },
      candidateMesh: inlineMesh,
    };
  });

  const activeSet = new Set(params.activeIds);
  const attachOrder: number[] = [];
  for (let i = slots.length - 1; i >= 0; i--) {
    if (activeSet.has(slots[i].entry.id)) attachOrder.push(i);
  }
  for (let i = slots.length - 1; i >= 0; i--) {
    if (!activeSet.has(slots[i].entry.id)) attachOrder.push(i);
  }

  let usedMeshBytes = 0;
  for (const idx of attachOrder) {
    const slot = slots[idx];
    if (!slot.candidateMesh) continue;
    const bytes = Buffer.byteLength(slot.candidateMesh, 'utf8');
    if (usedMeshBytes + bytes <= SERVER_STANDALONE_TIMELINE_MAX_MESH_BYTES) {
      slot.entry.dataText = slot.candidateMesh;
      slot.entry.hasCachedMesh = true;
      usedMeshBytes += bytes;
    } else {
      slot.entry.hasCachedMesh = false;
    }
  }

  return slots.map((s) => s.entry);
}

export async function serverBuildStandaloneTimelineAsync(params: {
  modelKey: string;
  timeline: TimelineMetadata;
  activeIds: readonly string[];
  inlineMeshes?: Record<string, string>;
  inlineSources?: Record<string, string>;
  store?: IterationStore;
  loadIterationAsync?: (
    modelKey: string,
    iterationId: string
  ) => Promise<LoadedIterationRecord | null>;
}): Promise<StandaloneTimelineEntry[]> {
  const store = params.store ?? getIterationStore();
  const loadIter =
    params.loadIterationAsync ??
    ((mKey: string, iterId: string) => store.getIterationAsync(mKey, iterId));
  const selected = selectStandaloneTimelineEntries(
    params.timeline.iterations,
    params.activeIds,
    STANDALONE_MAX_ITERATIONS
  );

  interface HydratedSlot {
    entry: StandaloneTimelineEntry;
    candidateMesh?: string;
  }

  const slots: HydratedSlot[] = [];
  for (const summary of selected) {
    const inlineMesh =
      params.inlineMeshes && Object.hasOwn(params.inlineMeshes, summary.id)
        ? params.inlineMeshes[summary.id]
        : undefined;
    const inlineSource =
      params.inlineSources && Object.hasOwn(params.inlineSources, summary.id)
        ? params.inlineSources[summary.id]
        : undefined;

    if (summary.id === 'git_head') {
      const headParams =
        inlineSource !== undefined ? parseCustomizerParameters(inlineSource) : undefined;
      const headState = headParams
        ? buildIterationParameterSnapshot(headParams, {}).parameterState
        : summary.parameterState;
      slots.push({
        entry: {
          ...summary,
          ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
          ...(headParams ? { parameters: headParams, overrides: {} } : {}),
          ...(headState
            ? { parameterState: headState, parameterCount: Object.keys(headState).length }
            : {}),
          hasCachedMesh: Boolean(inlineMesh),
        },
        candidateMesh: inlineMesh,
      });
      continue;
    }

    if (isValidIterationId(summary.id)) {
      const loaded = await loadIter(params.modelKey, summary.id);
      if (loaded) {
        const mesh = inlineMesh ?? loaded.dataText;
        slots.push({
          entry: {
            ...loaded.summary,
            sourceCode: loaded.sourceCode,
            parameters: loaded.parameters,
            overrides: loaded.overrides,
            parameterState: loaded.parameterState,
            parameterCount: Object.keys(loaded.parameterState).length,
            logs: loaded.logs,
            hasCachedMesh: false,
          },
          candidateMesh: mesh,
        });
        continue;
      }
    }

    slots.push({
      entry: {
        ...summary,
        ...(inlineSource !== undefined ? { sourceCode: inlineSource } : {}),
        hasCachedMesh: false,
      },
      candidateMesh: inlineMesh,
    });
  }

  const activeSet = new Set(params.activeIds);
  const attachOrder: number[] = [];
  for (let i = slots.length - 1; i >= 0; i--) {
    if (activeSet.has(slots[i].entry.id)) attachOrder.push(i);
  }
  for (let i = slots.length - 1; i >= 0; i--) {
    if (!activeSet.has(slots[i].entry.id)) attachOrder.push(i);
  }

  let usedMeshBytes = 0;
  for (const idx of attachOrder) {
    const slot = slots[idx];
    if (!slot.candidateMesh) continue;
    const bytes = Buffer.byteLength(slot.candidateMesh, 'utf8');
    if (usedMeshBytes + bytes <= SERVER_STANDALONE_TIMELINE_MAX_MESH_BYTES) {
      slot.entry.dataText = slot.candidateMesh;
      slot.entry.hasCachedMesh = true;
      usedMeshBytes += bytes;
    } else {
      slot.entry.hasCachedMesh = false;
    }
  }

  return slots.map((s) => s.entry);
}
