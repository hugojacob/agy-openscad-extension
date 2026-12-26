// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { extractDependencies } from '../shared/openscadParser.ts';
import type { ParameterValue, WorkspaceFilePayload } from '../shared/protocol.ts';
import { computeModelKey, isValidModelKey, type IterationStore } from './iterationStore.ts';

export const PATH_SEC_VALID_DEFINE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const PATH_SEC_TEXT_EXTENSIONS = new Set([
  '.scad',
  '.txt',
  '.dat',
  '.svg',
  '.dxf',
  '.off',
  '.csv',
]);

export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_SINGLE_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB per file
export const MAX_BUNDLE_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB aggregate bundle cap

export interface LocalFileBundle {
  absEntry: string;
  entryFile: string;
  sourceCode: string;
  files: WorkspaceFilePayload[];
  totalBytes: number;
}

export interface CollectLocalFileBundleOptions {
  maxFiles?: number;
  maxSingleFileBytes?: number;
  maxTotalBytes?: number;
}

export interface ContainedTargetPathOptions {
  candidateRaw: string;
  allowedRealRoots: readonly string[];
  label: string;
  outsideErrorMessage: string;
}

export interface AtomicWriteOptions {
  matchedRealRoot?: string;
  label?: string;
  tempPrefix?: string;
}

export function sanitizeOverrides(raw: unknown): Record<string, ParameterValue> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, ParameterValue> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!PATH_SEC_VALID_DEFINE_KEY.test(k)) {
      continue;
    }
    if (
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      typeof v === 'string' ||
      (Array.isArray(v) && v.every((item) => typeof item === 'number'))
    ) {
      clean[k] = v as ParameterValue;
    }
  }
  return clean;
}

export function isWithinRealRoot(realRoot: string, candidatePath: string): string | null {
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

export async function isWithinRealRootAsync(
  realRoot: string,
  candidatePath: string
): Promise<{ relPath: string; realPath: string } | null> {
  try {
    const realCand = await realpath(candidatePath);
    const rel = relative(realRoot, realCand).replace(/\\/g, '/');
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      return null;
    }
    return { relPath: rel, realPath: realCand };
  } catch {
    return null;
  }
}

/**
 * Verifies that no path segment strictly below matchedRealRoot is a symlink.
 * Stops at matchedRealRoot so OS-level symlinks above the root (e.g. /var -> /private/var)
 * are not treated as user symlinks.
 */
export function serverAssertNoSymlinkBelowRoot(
  candidatePath: string,
  matchedRealRoot: string,
  label = 'output file'
): void {
  let cur = resolve(candidatePath);
  for (;;) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cur);
        if (parent === cur) {
          return;
        }
        cur = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write ${label} through symlink: "${cur}"`);
    }

    if (realpathSync(cur) === matchedRealRoot) {
      return;
    }

    const parent = dirname(cur);
    if (parent === cur) {
      return;
    }
    cur = parent;
  }
}

/**
 * Shared ancestor symlink-walk and root-containment resolver used by both
 * standalone HTML preview exports and CAD file exports.
 */
export function resolveContainedTargetPath(options: ContainedTargetPathOptions): {
  canonicalTarget: string;
  matchedRealRoot: string;
} {
  const { candidateRaw, allowedRealRoots, label, outsideErrorMessage } = options;

  const missingSegments: string[] = [];
  let deepestExisting = candidateRaw;
  let deepestSt: ReturnType<typeof lstatSync>;
  for (;;) {
    try {
      deepestSt = lstatSync(deepestExisting);
      if (deepestSt.isSymbolicLink()) {
        throw new Error(`Refusing to write ${label} through symlink: "${deepestExisting}"`);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(deepestExisting);
        if (parent === deepestExisting) {
          throw new Error(`No existing ancestor directory for ${label}: "${candidateRaw}"`);
        }
        missingSegments.unshift(basename(deepestExisting));
        deepestExisting = parent;
        continue;
      }
      throw err;
    }
  }

  if (missingSegments.length > 0 && !deepestSt.isDirectory()) {
    throw new Error(`Parent path for ${label} is not a directory: "${deepestExisting}"`);
  }

  const realDeepest = realpathSync(deepestExisting);
  const canonicalTarget =
    missingSegments.length > 0 ? join(realDeepest, ...missingSegments) : realDeepest;

  let matchedRealRoot: string | undefined;
  for (const root of allowedRealRoots) {
    const rel = relative(root, canonicalTarget);
    if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      matchedRealRoot = root;
      break;
    }
  }
  if (!matchedRealRoot) {
    throw new Error(outsideErrorMessage);
  }

  serverAssertNoSymlinkBelowRoot(candidateRaw, matchedRealRoot, label);
  serverAssertNoSymlinkBelowRoot(canonicalTarget, matchedRealRoot, label);

  return { canonicalTarget, matchedRealRoot };
}

/**
 * Unified atomic file writer with cryptographic temp-file nonce, pre-write symlink
 * verification, and Windows EPERM/EBUSY/EEXIST rename fallback.
 */
export function writeFileAtomicSafe(
  targetPath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): void {
  const label = options.label ?? 'file';
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });

  if (options.matchedRealRoot) {
    serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
  } else {
    try {
      const existingSt = lstatSync(targetPath);
      if (existingSt.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink for ${label}: "${targetPath}"`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const nonce = randomBytes(8).toString('hex');
  const prefix = options.tempPrefix ?? 'openscad-atomic';
  const tmpPath = join(dir, `.${prefix}-${process.pid}-${Date.now()}-${nonce}.tmp`);

  try {
    if (typeof data === 'string') {
      writeFileSync(tmpPath, data, 'utf8');
    } else {
      writeFileSync(tmpPath, data);
    }

    if (options.matchedRealRoot) {
      serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
    }

    try {
      renameSync(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        copyFileSync(tmpPath, targetPath);
        unlinkSync(tmpPath);
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

/**
 * Collects a workspace .scad file and its local dependencies asynchronously while enforcing
 * realpath containment, a 200-file cap, per-file byte limit, and total byte limit.
 */
export async function collectLocalFileBundle(
  entryFilePath: string,
  options: CollectLocalFileBundleOptions = {}
): Promise<LocalFileBundle> {
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? MAX_BUNDLE_FILES));
  const maxSingleFileBytes = Math.max(
    1,
    Math.floor(options.maxSingleFileBytes ?? MAX_BUNDLE_SINGLE_FILE_BYTES)
  );
  const maxTotalBytes = Math.max(
    maxSingleFileBytes,
    Math.floor(options.maxTotalBytes ?? MAX_BUNDLE_TOTAL_BYTES)
  );

  const resolvedEntry = resolve(entryFilePath);
  if (!resolvedEntry.toLowerCase().endsWith('.scad')) {
    throw new Error(`Entry file must be a .scad file: "${entryFilePath}"`);
  }

  let entryStat;
  try {
    entryStat = await stat(resolvedEntry);
  } catch {
    throw new Error(`OpenSCAD file not found: "${entryFilePath}"`);
  }
  if (!entryStat.isFile()) {
    throw new Error(`OpenSCAD file not found: "${entryFilePath}"`);
  }

  const realEntry = await realpath(resolvedEntry);
  const realRoot = dirname(realEntry);
  const visited = new Set<string>();
  const queue: string[] = [realEntry];
  const files: WorkspaceFilePayload[] = [];
  let entrySource = '';
  let totalBytes = 0;

  while (queue.length > 0 && files.length < maxFiles) {
    const curr = queue.shift()!;
    if (visited.has(curr)) {
      continue;
    }

    const contained = await isWithinRealRootAsync(realRoot, curr);
    if (!contained) {
      continue;
    }
    const { relPath, realPath: realCurr } = contained;
    if (visited.has(realCurr)) {
      continue;
    }

    let fileStat;
    try {
      fileStat = await stat(realCurr);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) {
      continue;
    }

    if (fileStat.size > maxSingleFileBytes) {
      throw new Error(
        `File "${relPath}" (${fileStat.size} bytes) exceeds maximum allowed bundle file size (${maxSingleFileBytes} bytes).`
      );
    }
    if (totalBytes + fileStat.size > maxTotalBytes) {
      throw new Error(
        `Project bundle exceeds maximum aggregate size (${maxTotalBytes} bytes) while reading "${relPath}".`
      );
    }

    visited.add(realCurr);
    totalBytes += fileStat.size;

    const lower = relPath.toLowerCase();
    const isText = Array.from(PATH_SEC_TEXT_EXTENSIONS).some((ext) => lower.endsWith(ext));
    let textContent: string | undefined;
    if (isText) {
      textContent = await readFile(realCurr, 'utf8');
      if (realCurr === realEntry) {
        entrySource = textContent;
      }
      files.push({ path: relPath, content: textContent, encoding: 'utf8' });
    } else {
      const bin = await readFile(realCurr);
      files.push({ path: relPath, content: bin.toString('base64'), encoding: 'base64' });
    }

    if (textContent !== undefined && lower.endsWith('.scad')) {
      for (const dep of extractDependencies(textContent)) {
        const candidates = [resolve(dirname(realCurr), dep.path), resolve(realRoot, dep.path)];
        for (const candidate of candidates) {
          try {
            const candStat = await stat(candidate);
            if (candStat.isFile() && (await isWithinRealRootAsync(realRoot, candidate))) {
              queue.push(candidate);
              break;
            }
          } catch {
            // Dependency candidate missing; try next search root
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
    totalBytes,
  };
}

/**
 * LRU registry mapping opaque session projectId tokens to model-authorized .scad paths.
 * Promotes entries on both registration and access so active projects are never prematurely evicted.
 */
export class AuthorizedProjectRegistry {
  private readonly projects = new Map<string, string>();
  private readonly maxEntries: number;
  private counter = 0;

  constructor(maxEntries = 20) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.projects.size;
  }

  register(absFilePath: string): string {
    for (const [id, existing] of this.projects.entries()) {
      if (existing === absFilePath) {
        // Promote to MRU tail on re-registration
        this.projects.delete(id);
        this.projects.set(id, existing);
        return id;
      }
    }
    const id = `proj_${++this.counter}`;
    this.projects.set(id, absFilePath);
    while (this.projects.size > this.maxEntries) {
      const oldest = this.projects.keys().next().value;
      if (!oldest) break;
      this.projects.delete(oldest);
    }
    return id;
  }

  get(projectId: string): string | undefined {
    const existing = this.projects.get(projectId);
    if (existing === undefined) {
      return undefined;
    }
    // Promote to MRU tail on access (true LRU)
    this.projects.delete(projectId);
    this.projects.set(projectId, existing);
    return existing;
  }

  has(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  clear(): void {
    this.projects.clear();
  }

  /**
   * Resolves a workspace file path for a modelKey.
   * When requireProjectId is true (disk-mutating operations such as restore_iteration),
   * an explicit valid session projectId matching modelKey is strictly required.
   */
  resolveForModel(
    modelKey: string,
    projectId: string | undefined,
    store: IterationStore,
    options: { requireProjectId?: boolean } = {}
  ): string | undefined {
    if (projectId) {
      const projPath = this.get(projectId);
      if (!projPath) {
        throw new Error(`Unknown or expired projectId: "${projectId}"`);
      }
      const expectedKey = computeModelKey({ filePath: projPath }).modelKey;
      if (modelKey && modelKey !== expectedKey) {
        throw new Error(`projectId "${projectId}" does not match modelKey "${modelKey}".`);
      }
      return projPath;
    }

    if (options.requireProjectId) {
      return undefined;
    }

    if (modelKey && isValidModelKey(modelKey)) {
      const info = store.getModelInfo(modelKey);
      if (info?.filePath && info.filePath.toLowerCase().endsWith('.scad')) {
        if (existsSync(info.filePath)) {
          const real = realpathSync(info.filePath);
          if (computeModelKey({ filePath: real }).modelKey === modelKey) {
            return real;
          }
          return undefined;
        }
        return info.filePath;
      }
    }

    return undefined;
  }
}

export const defaultAuthorizedProjects = new AuthorizedProjectRegistry(20);

export function registerAuthorizedProject(absFilePath: string): string {
  return defaultAuthorizedProjects.register(absFilePath);
}

export function getAuthorizedProjectPath(projectId: string): string | undefined {
  return defaultAuthorizedProjects.get(projectId);
}
