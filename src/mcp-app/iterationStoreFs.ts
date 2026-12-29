// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rm, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzip } from 'node:zlib';
import type {
  IterationSummary,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { SpatialPin } from '../shared/spatialPins.ts';
import {
  ensureOwnedPrivateDirSync,
  writeFileAtomicSafe,
  writeFileAtomicSafeAsync,
} from './atomicFs.ts';
import {
  iterStoreNormalizeExternalRelPath,
  iterStoreParseManifestRecord,
  sanitizePersistedPins,
} from './iterationStoreSanitizers.ts';
import {
  ITERATION_SAFE_FILENAME_RE,
  ITERATION_STALE_TMP_MS,
  isValidIterationId,
  type ExternalIterationFileRef,
  type ReadPinsOutcome,
  type ResolvedModelIdentity,
  type StoredIterationMeta,
  type StoredModelManifest,
  type StoredModelMigrationMarker,
  type StoredPinsFile,
} from './iterationStoreTypes.ts';

export const iterStoreGzipAsync = promisify(gzip);
export const iterStoreGunzipAsync = promisify(gunzip);

export function iterStoreSafeHomedir(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

export function iterStoreSha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function iterStoreShortIdHash(
  modelKey: string,
  index: number,
  depsSha256: string,
  timestamp: number
): string {
  return createHash('sha256')
    .update(`${modelKey}\0${index}\0${depsSha256}\0${timestamp}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
}

/**
 * Resolves the disk-backed iteration storage root strictly outside user Git repositories.
 */
export function resolveIterationStoreDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const explicit = env.OPENSCAD_ITERATIONS_DIR?.trim();
  if (explicit) {
    return resolve(explicit);
  }

  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return join(resolve(pluginData), 'iterations');
  }

  const pluginDataAlias = env.OPENSCAD_PLUGIN_DATA?.trim();
  if (pluginDataAlias) {
    return join(resolve(pluginDataAlias), 'iterations');
  }

  const useOsHome = env === process.env;
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return join(resolve(localAppData), 'openscad-preview', 'iterations');
    }
    const winHome =
      env.USERPROFILE?.trim() || env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (winHome) {
      return join(resolve(winHome), 'AppData', 'Local', 'openscad-preview', 'iterations');
    }
  } else if (platform === 'darwin') {
    const macHome = env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (macHome) {
      return join(resolve(macHome), 'Library', 'Caches', 'openscad-preview', 'iterations');
    }
  } else {
    const xdgCache = env.XDG_CACHE_HOME?.trim();
    if (xdgCache) {
      return join(resolve(xdgCache), 'openscad-preview', 'iterations');
    }
    const posixHome = env.HOME?.trim() || (useOsHome ? iterStoreSafeHomedir() : '');
    if (posixHome) {
      return join(resolve(posixHome), '.cache', 'openscad-preview', 'iterations');
    }
  }

  return join(tmpdir(), 'openscad-iterations');
}

/**
 * Computes a deterministic 64-hex SHA-256 model timeline key scoped by canonical file realpath
 * (for workspace files) or normalized displayName (for inline snippets).
 */
export function computeModelKey(input: {
  filePath?: string;
  displayName?: string;
}): ResolvedModelIdentity {
  const rawFile = input.filePath?.trim();
  if (rawFile) {
    const abs = resolve(rawFile);
    let canonicalPath = abs;
    try {
      canonicalPath = realpathSync(abs);
    } catch {
      // File may not exist yet; fall back to resolved absolute path
    }
    const canonicalId = `file:${canonicalPath}`;
    const displayName = input.displayName?.trim() || basename(canonicalPath) || 'model.scad';
    return {
      modelKey: iterStoreSha256Hex(canonicalId),
      canonicalId,
      displayName,
      isInline: false,
      isUnnamedInline: false,
      filePath: canonicalPath,
    };
  }

  const normalizedName = (input.displayName ?? '').trim().replace(/\s+/g, ' ');
  const isUnnamedInline = !normalizedName || normalizedName.toLowerCase() === 'model.scad';
  const canonicalId = isUnnamedInline
    ? 'inline:__unnamed__'
    : `inline:${normalizedName.toLowerCase()}`;
  const displayName = normalizedName || 'model.scad';

  return {
    modelKey: iterStoreSha256Hex(canonicalId),
    canonicalId,
    displayName,
    isInline: true,
    isUnnamedInline,
  };
}

export function iterStoreEnsureSafeRootDir(rawDir: string, requirePrivateOwner = false): string {
  if (requirePrivateOwner) {
    ensureOwnedPrivateDirSync(rawDir, 'iteration store root');
    return realpathSync(rawDir);
  }
  try {
    const st = lstatSync(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to open iteration store: root directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to open iteration store: root path is not a directory ("${rawDir}")`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      mkdirSync(rawDir, { recursive: true });
      const createdSt = lstatSync(rawDir);
      if (createdSt.isSymbolicLink()) {
        throw new Error(`Refusing to open iteration store: root directory is a symlink ("${rawDir}")`);
      }
      if (!createdSt.isDirectory()) {
        throw new Error(
          `Refusing to open iteration store: root path is not a directory ("${rawDir}")`
        );
      }
    } else {
      throw err;
    }
  }
  return realpathSync(rawDir);
}

export function iterStoreAssertWithinRealRoot(realRoot: string, targetPath: string): string {
  const resolved = resolve(targetPath);
  const rel = relative(realRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes iteration store root: "${targetPath}"`);
  }

  const segments = rel.split(sep).filter((s) => s.length > 0);
  let cur = realRoot;
  let deepestExisting = realRoot;
  for (const segment of segments) {
    cur = join(cur, segment);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to follow symlink inside iteration store: "${cur}"`);
      }
      deepestExisting = cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
  }

  const realExisting = realpathSync(deepestExisting);
  if (realExisting !== realRoot && !realExisting.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Resolved path escapes iteration store root: "${targetPath}"`);
  }

  return resolved;
}

export async function iterStoreAssertWithinRealRootAsync(
  realRoot: string,
  targetPath: string
): Promise<string> {
  const resolved = resolve(targetPath);
  const rel = relative(realRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes iteration store root: "${targetPath}"`);
  }

  const segments = rel.split(sep).filter((s) => s.length > 0);
  let cur = realRoot;
  let deepestExisting = realRoot;
  for (const segment of segments) {
    cur = join(cur, segment);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to follow symlink inside iteration store: "${cur}"`);
      }
      deepestExisting = cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
  }

  const realExisting = await realpath(deepestExisting);
  if (realExisting !== realRoot && !realExisting.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Resolved path escapes iteration store root: "${targetPath}"`);
  }

  return resolved;
}

export function iterStoreWriteFileAtomic(
  realRoot: string,
  targetPath: string,
  data: Buffer | string
): void {
  const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
  const dir = dirname(safeTarget);
  iterStoreAssertWithinRealRoot(realRoot, dir);
  writeFileAtomicSafe(safeTarget, data, {
    matchedRealRoot: realRoot,
    label: 'iteration store file',
    tempPrefix: 'iter-store',
  });
}

export async function iterStoreWriteFileAtomicAsync(
  realRoot: string,
  targetPath: string,
  data: Buffer | string
): Promise<void> {
  const safeTarget = await iterStoreAssertWithinRealRootAsync(realRoot, targetPath);
  const dir = dirname(safeTarget);
  await iterStoreAssertWithinRealRootAsync(realRoot, dir);
  await writeFileAtomicSafeAsync(safeTarget, data, {
    matchedRealRoot: realRoot,
    label: 'iteration store file',
    tempPrefix: 'iter-store',
  });
}

export function iterStoreReadTextOrGzipSync(filePath: string): string {
  const raw = readFileSync(filePath);
  if (filePath.endsWith('.gz') || (raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b)) {
    return gunzipSync(raw).toString('utf8');
  }
  return raw.toString('utf8');
}

export async function iterStoreReadTextOrGzipAsync(filePath: string): Promise<string> {
  const raw = await readFile(filePath);
  if (filePath.endsWith('.gz') || (raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b)) {
    const inflated = await iterStoreGunzipAsync(raw);
    return inflated.toString('utf8');
  }
  return raw.toString('utf8');
}

export function iterStoreIsRegularFile(realRoot: string, targetPath: string): boolean {
  try {
    const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
    const st = lstatSync(safeTarget);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export async function iterStoreIsRegularFileAsync(
  realRoot: string,
  targetPath: string
): Promise<boolean> {
  try {
    const safeTarget = await iterStoreAssertWithinRealRootAsync(realRoot, targetPath);
    const st = await lstat(safeTarget);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function iterStoreSafeUnlink(realRoot: string, targetPath: string): number {
  try {
    const safeTarget = iterStoreAssertWithinRealRoot(realRoot, targetPath);
    const st = lstatSync(safeTarget);
    if (st.isSymbolicLink() || !st.isFile()) {
      return 0;
    }
    const size = st.size;
    unlinkSync(safeTarget);
    return size;
  } catch {
    return 0;
  }
}

export async function iterStoreSafeUnlinkAsync(
  realRoot: string,
  targetPath: string
): Promise<number> {
  try {
    const safeTarget = await iterStoreAssertWithinRealRootAsync(realRoot, targetPath);
    const st = await lstat(safeTarget);
    if (st.isSymbolicLink() || !st.isFile()) {
      return 0;
    }
    const size = st.size;
    await unlink(safeTarget);
    return size;
  } catch {
    return 0;
  }
}

export function iterStoreMeasureDirBytes(
  realRoot: string,
  dirPath: string,
  sweepTmpNowMs?: number
): number {
  let bytes = 0;
  let entries: Dirent[];
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, dirPath);
    entries = readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dirPath, entry.name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        bytes += iterStoreMeasureDirBytes(realRoot, full, sweepTmpNowMs);
      } else if (st.isFile()) {
        if (
          entry.name.includes('.tmp.') ||
          (entry.name.startsWith('.') && entry.name.endsWith('.tmp'))
        ) {
          if (sweepTmpNowMs !== undefined && sweepTmpNowMs - st.mtimeMs > ITERATION_STALE_TMP_MS) {
            try {
              unlinkSync(full);
            } catch {
              // Ignore
            }
          }
          continue;
        }
        bytes += st.size;
      }
    } catch {
      // Ignore concurrent removals
    }
  }
  return bytes;
}

export async function iterStoreMeasureDirBytesAsync(
  realRoot: string,
  dirPath: string,
  sweepTmpNowMs?: number
): Promise<number> {
  let bytes = 0;
  let entries: Dirent[];
  try {
    const safeDir = await iterStoreAssertWithinRealRootAsync(realRoot, dirPath);
    entries = await readdir(safeDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let processed = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (++processed % 64 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const full = join(dirPath, entry.name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        bytes += await iterStoreMeasureDirBytesAsync(realRoot, full, sweepTmpNowMs);
      } else if (st.isFile()) {
        if (
          entry.name.includes('.tmp.') ||
          (entry.name.startsWith('.') && entry.name.endsWith('.tmp'))
        ) {
          if (sweepTmpNowMs !== undefined && sweepTmpNowMs - st.mtimeMs > ITERATION_STALE_TMP_MS) {
            await unlink(full).catch(() => {});
          }
          continue;
        }
        bytes += st.size;
      }
    } catch {
      // Ignore concurrent removals
    }
  }
  return bytes;
}

export function iterStoreSafeRemoveDir(realRoot: string, dirPath: string): number {
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, dirPath);
    const st = lstatSync(safeDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 0;
    }
    const freed = iterStoreMeasureDirBytes(realRoot, safeDir);
    rmSync(safeDir, { recursive: true, force: true });
    return freed;
  } catch {
    return 0;
  }
}

export async function iterStoreSafeRemoveDirAsync(
  realRoot: string,
  dirPath: string
): Promise<number> {
  try {
    const safeDir = await iterStoreAssertWithinRealRootAsync(realRoot, dirPath);
    const st = await lstat(safeDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 0;
    }
    const freed = await iterStoreMeasureDirBytesAsync(realRoot, safeDir);
    await rm(safeDir, { recursive: true, force: true });
    return freed;
  } catch {
    return 0;
  }
}

export function iterStorePruneStaleFiles(
  realRoot: string,
  baseDir: string,
  keepRelPaths: ReadonlySet<string>,
  relPrefix = ''
): boolean {
  const curDir = relPrefix ? join(baseDir, ...relPrefix.split('/')) : baseDir;
  let entries: Dirent[];
  try {
    const safeDir = iterStoreAssertWithinRealRoot(realRoot, curDir);
    entries = readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return true;
  }

  let hasRemaining = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      hasRemaining = true;
      continue;
    }
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = join(curDir, entry.name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        hasRemaining = true;
        continue;
      }
      if (st.isDirectory()) {
        const subEmpty = iterStorePruneStaleFiles(realRoot, baseDir, keepRelPaths, relPath);
        if (subEmpty) {
          try {
            rmSync(fullPath, { recursive: true, force: true });
          } catch {
            hasRemaining = true;
          }
        } else {
          hasRemaining = true;
        }
      } else if (st.isFile()) {
        if (!keepRelPaths.has(relPath)) {
          iterStoreSafeUnlink(realRoot, fullPath);
        } else {
          hasRemaining = true;
        }
      }
    } catch {
      // Ignore concurrent filesystem changes
    }
  }
  return !hasRemaining;
}

export async function iterStorePruneStaleFilesAsync(
  realRoot: string,
  baseDir: string,
  keepRelPaths: ReadonlySet<string>,
  relPrefix = ''
): Promise<boolean> {
  const curDir = relPrefix ? join(baseDir, ...relPrefix.split('/')) : baseDir;
  let entries: Dirent[];
  try {
    const safeDir = await iterStoreAssertWithinRealRootAsync(realRoot, curDir);
    entries = await readdir(safeDir, { withFileTypes: true });
  } catch {
    return true;
  }

  let hasRemaining = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      hasRemaining = true;
      continue;
    }
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = join(curDir, entry.name);
    try {
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        hasRemaining = true;
        continue;
      }
      if (st.isDirectory()) {
        const subEmpty = await iterStorePruneStaleFilesAsync(
          realRoot,
          baseDir,
          keepRelPaths,
          relPath
        );
        if (subEmpty) {
          try {
            await rm(fullPath, { recursive: true, force: true });
          } catch {
            hasRemaining = true;
          }
        } else {
          hasRemaining = true;
        }
      } else if (st.isFile()) {
        if (!keepRelPaths.has(relPath)) {
          await iterStoreSafeUnlinkAsync(realRoot, fullPath);
        } else {
          hasRemaining = true;
        }
      }
    } catch {
      // Ignore concurrent filesystem changes
    }
  }
  return !hasRemaining;
}

export function iterStoreWriteExternalFilesSync(
  realRoot: string,
  targetDir: string,
  files: WorkspaceFilePayload[],
  pruneStale: boolean
): number {
  const safeTargetDir = iterStoreAssertWithinRealRoot(realRoot, targetDir);
  mkdirSync(safeTargetDir, { recursive: true });
  const keep = new Set<string>();
  let totalBytes = 0;

  for (const file of files) {
    const safeRel = iterStoreNormalizeExternalRelPath(file.path);
    if (!safeRel) continue;
    const destPath = iterStoreAssertWithinRealRoot(
      realRoot,
      join(safeTargetDir, ...safeRel.split('/'))
    );
    iterStoreAssertWithinRealRoot(safeTargetDir, destPath);
    const rawBuf =
      file.encoding === 'base64'
        ? Buffer.from(file.content, 'base64')
        : Buffer.from(file.content, 'utf8');
    iterStoreWriteFileAtomic(realRoot, destPath, rawBuf);
    keep.add(safeRel);
    totalBytes += rawBuf.byteLength;
  }

  if (pruneStale) {
    iterStorePruneStaleFiles(realRoot, safeTargetDir, keep);
  }
  return totalBytes;
}

export async function iterStoreWriteExternalFilesAsync(
  realRoot: string,
  targetDir: string,
  files: WorkspaceFilePayload[],
  pruneStale: boolean
): Promise<number> {
  const safeTargetDir = await iterStoreAssertWithinRealRootAsync(realRoot, targetDir);
  await mkdir(safeTargetDir, { recursive: true });
  const keep = new Set<string>();
  let totalBytes = 0;

  for (const file of files) {
    const safeRel = iterStoreNormalizeExternalRelPath(file.path);
    if (!safeRel) continue;
    const destPath = await iterStoreAssertWithinRealRootAsync(
      realRoot,
      join(safeTargetDir, ...safeRel.split('/'))
    );
    await iterStoreAssertWithinRealRootAsync(safeTargetDir, destPath);
    const rawBuf =
      file.encoding === 'base64'
        ? Buffer.from(file.content, 'base64')
        : Buffer.from(file.content, 'utf8');
    await iterStoreWriteFileAtomicAsync(realRoot, destPath, rawBuf);
    keep.add(safeRel);
    totalBytes += rawBuf.byteLength;
  }

  if (pruneStale) {
    await iterStorePruneStaleFilesAsync(realRoot, safeTargetDir, keep);
  }
  return totalBytes;
}

export function iterStoreResolveExternalFilesSync(params: {
  realRoot: string;
  modelDir: string;
  itemsDir: string;
  iterationId: string;
  entryFile: string;
  parsed: Record<string, unknown>;
  allowSourceFallback: boolean;
}): {
  sourceCode: string;
  files: WorkspaceFilePayload[];
  missingExternalFiles: ExternalIterationFileRef[];
} {
  const { realRoot, modelDir, itemsDir, iterationId, entryFile, parsed, allowSourceFallback } =
    params;
  const rawExternalDir =
    typeof parsed.externalFilesDir === 'string' && isValidIterationId(parsed.externalFilesDir)
      ? parsed.externalFilesDir
      : iterationId;
  const iterFilesDir = iterStoreAssertWithinRealRoot(realRoot, join(itemsDir, rawExternalDir));
  const sourceDir = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, 'source'));

  const readDiskFile = (safeRel: string, encoding: 'utf8' | 'base64'): string | null => {
    const parts = safeRel.split('/');
    const primary = iterStoreAssertWithinRealRoot(realRoot, join(iterFilesDir, ...parts));
    if (iterStoreIsRegularFile(realRoot, primary)) {
      const raw = readFileSync(primary);
      return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
    }
    if (allowSourceFallback) {
      const fallback = iterStoreAssertWithinRealRoot(realRoot, join(sourceDir, ...parts));
      if (iterStoreIsRegularFile(realRoot, fallback)) {
        const raw = readFileSync(fallback);
        return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
      }
    }
    return null;
  };

  const hydratedFiles: WorkspaceFilePayload[] = [];
  const missingExternalFiles: ExternalIterationFileRef[] = [];
  const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path !== 'string') continue;
    const encoding: 'utf8' | 'base64' = obj.encoding === 'base64' ? 'base64' : 'utf8';

    if (typeof obj.content === 'string') {
      hydratedFiles.push({ path: obj.path, content: obj.content, encoding });
      continue;
    }

    const safeRel = iterStoreNormalizeExternalRelPath(obj.path);
    if (!safeRel) continue;
    const content = readDiskFile(safeRel, encoding);
    if (content !== null) {
      hydratedFiles.push({ path: safeRel, content, encoding });
    } else {
      missingExternalFiles.push({ path: safeRel, encoding, external: true });
    }
  }

  let sourceCode = typeof parsed.sourceCode === 'string' ? parsed.sourceCode : '';
  const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? entryFile;
  const safeEntryLower = safeEntry.toLowerCase();
  const findEntryFile = (list: WorkspaceFilePayload[]): WorkspaceFilePayload | undefined =>
    list.find(
      (f) => f.path === safeEntry || iterStoreNormalizeExternalRelPath(f.path) === safeEntry
    ) ??
    list.find((f) => {
      const norm = iterStoreNormalizeExternalRelPath(f.path) ?? f.path;
      return norm.toLowerCase() === safeEntryLower;
    });

  if (typeof parsed.sourceCode !== 'string') {
    const matchedEntry = findEntryFile(hydratedFiles);
    if (matchedEntry && matchedEntry.encoding !== 'base64' && matchedEntry.content.length > 0) {
      sourceCode = matchedEntry.content;
    } else {
      const safeRel = iterStoreNormalizeExternalRelPath(entryFile);
      if (safeRel) {
        const direct = readDiskFile(safeRel, 'utf8');
        if (direct !== null) {
          sourceCode = direct;
        } else if (!missingExternalFiles.some((m) => m.path === safeRel)) {
          missingExternalFiles.push({ path: safeRel, encoding: 'utf8', external: true });
        }
      }
    }
  }

  if (sourceCode.length > 0 && !findEntryFile(hydratedFiles)) {
    const normalizedForFiles = iterStoreNormalizeExternalRelPath(entryFile) ?? 'main.scad';
    hydratedFiles.unshift({
      path: normalizedForFiles,
      content: sourceCode,
      encoding: 'utf8',
    });
  }

  return { sourceCode, files: hydratedFiles, missingExternalFiles };
}

export async function iterStoreResolveExternalFilesAsync(params: {
  realRoot: string;
  modelDir: string;
  itemsDir: string;
  iterationId: string;
  entryFile: string;
  parsed: Record<string, unknown>;
  allowSourceFallback: boolean;
}): Promise<{
  sourceCode: string;
  files: WorkspaceFilePayload[];
  missingExternalFiles: ExternalIterationFileRef[];
}> {
  const { realRoot, modelDir, itemsDir, iterationId, entryFile, parsed, allowSourceFallback } =
    params;
  const rawExternalDir =
    typeof parsed.externalFilesDir === 'string' && isValidIterationId(parsed.externalFilesDir)
      ? parsed.externalFilesDir
      : iterationId;
  const iterFilesDir = await iterStoreAssertWithinRealRootAsync(
    realRoot,
    join(itemsDir, rawExternalDir)
  );
  const sourceDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(modelDir, 'source'));

  const readDiskFileAsync = async (
    safeRel: string,
    encoding: 'utf8' | 'base64'
  ): Promise<string | null> => {
    const parts = safeRel.split('/');
    const primary = await iterStoreAssertWithinRealRootAsync(
      realRoot,
      join(iterFilesDir, ...parts)
    );
    if (await iterStoreIsRegularFileAsync(realRoot, primary)) {
      const raw = await readFile(primary);
      return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
    }
    if (allowSourceFallback) {
      const fallback = await iterStoreAssertWithinRealRootAsync(
        realRoot,
        join(sourceDir, ...parts)
      );
      if (await iterStoreIsRegularFileAsync(realRoot, fallback)) {
        const raw = await readFile(fallback);
        return encoding === 'base64' ? raw.toString('base64') : raw.toString('utf8');
      }
    }
    return null;
  };

  const hydratedFiles: WorkspaceFilePayload[] = [];
  const missingExternalFiles: ExternalIterationFileRef[] = [];
  const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.path !== 'string') continue;
    const encoding: 'utf8' | 'base64' = obj.encoding === 'base64' ? 'base64' : 'utf8';

    if (typeof obj.content === 'string') {
      hydratedFiles.push({ path: obj.path, content: obj.content, encoding });
      continue;
    }

    const safeRel = iterStoreNormalizeExternalRelPath(obj.path);
    if (!safeRel) continue;
    const content = await readDiskFileAsync(safeRel, encoding);
    if (content !== null) {
      hydratedFiles.push({ path: safeRel, content, encoding });
    } else {
      missingExternalFiles.push({ path: safeRel, encoding, external: true });
    }
  }

  let sourceCode = typeof parsed.sourceCode === 'string' ? parsed.sourceCode : '';
  const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? entryFile;
  const safeEntryLower = safeEntry.toLowerCase();
  const findEntryFile = (list: WorkspaceFilePayload[]): WorkspaceFilePayload | undefined =>
    list.find(
      (f) => f.path === safeEntry || iterStoreNormalizeExternalRelPath(f.path) === safeEntry
    ) ??
    list.find((f) => {
      const norm = iterStoreNormalizeExternalRelPath(f.path) ?? f.path;
      return norm.toLowerCase() === safeEntryLower;
    });

  if (typeof parsed.sourceCode !== 'string') {
    const matchedEntry = findEntryFile(hydratedFiles);
    if (matchedEntry && matchedEntry.encoding !== 'base64' && matchedEntry.content.length > 0) {
      sourceCode = matchedEntry.content;
    } else {
      const safeRel = iterStoreNormalizeExternalRelPath(entryFile);
      if (safeRel) {
        const direct = await readDiskFileAsync(safeRel, 'utf8');
        if (direct !== null) {
          sourceCode = direct;
        } else if (!missingExternalFiles.some((m) => m.path === safeRel)) {
          missingExternalFiles.push({ path: safeRel, encoding: 'utf8', external: true });
        }
      }
    }
  }

  if (sourceCode.length > 0 && !findEntryFile(hydratedFiles)) {
    const normalizedForFiles = iterStoreNormalizeExternalRelPath(entryFile) ?? 'main.scad';
    hydratedFiles.unshift({
      path: normalizedForFiles,
      content: sourceCode,
      encoding: 'utf8',
    });
  }

  return { sourceCode, files: hydratedFiles, missingExternalFiles };
}

export function iterStoreResolveExistingMeshPathSync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meshFileName: string
): string | null {
  if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
    return null;
  }
  const primary = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, meshSubdir, meshFileName));
  if (iterStoreIsRegularFile(realRoot, primary)) {
    return primary;
  }
  if (meshSubdir !== 'items') {
    const legacy = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, 'items', meshFileName));
    if (iterStoreIsRegularFile(realRoot, legacy)) {
      return legacy;
    }
  }
  return null;
}

export async function iterStoreResolveExistingMeshPathAsync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meshFileName: string
): Promise<string | null> {
  if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
    return null;
  }
  const primary = await iterStoreAssertWithinRealRootAsync(
    realRoot,
    join(modelDir, meshSubdir, meshFileName)
  );
  if (await iterStoreIsRegularFileAsync(realRoot, primary)) {
    return primary;
  }
  if (meshSubdir !== 'items') {
    const legacy = await iterStoreAssertWithinRealRootAsync(
      realRoot,
      join(modelDir, 'items', meshFileName)
    );
    if (await iterStoreIsRegularFileAsync(realRoot, legacy)) {
      return legacy;
    }
  }
  return null;
}

export function iterStoreUnlinkMeshFileSync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meshFileName: string | undefined
): number {
  if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
    return 0;
  }
  let freed = iterStoreSafeUnlink(realRoot, join(modelDir, meshSubdir, meshFileName));
  if (meshSubdir !== 'items') {
    freed += iterStoreSafeUnlink(realRoot, join(modelDir, 'items', meshFileName));
  }
  return freed;
}

export async function iterStoreUnlinkMeshFileAsync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meshFileName: string | undefined
): Promise<number> {
  if (!meshFileName || !ITERATION_SAFE_FILENAME_RE.test(meshFileName)) {
    return 0;
  }
  let freed = await iterStoreSafeUnlinkAsync(realRoot, join(modelDir, meshSubdir, meshFileName));
  if (meshSubdir !== 'items') {
    freed += await iterStoreSafeUnlinkAsync(realRoot, join(modelDir, 'items', meshFileName));
  }
  return freed;
}

export function iterStoreReadManifestSync(
  realRoot: string,
  modelKey: string
): StoredModelManifest | null {
  const modelDir = iterStoreAssertWithinRealRoot(realRoot, join(realRoot, modelKey));
  const manifestPath = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, 'manifest.json'));
  if (!existsSync(manifestPath)) {
    return null;
  }
  try {
    const st = lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    return iterStoreParseManifestRecord(modelKey, parsed);
  } catch {
    return null;
  }
}

export async function iterStoreReadManifestAsync(
  realRoot: string,
  modelKey: string
): Promise<StoredModelManifest | null> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, modelKey));
  const manifestPath = await iterStoreAssertWithinRealRootAsync(
    realRoot,
    join(modelDir, 'manifest.json')
  );
  try {
    const st = await lstat(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const raw = await readFile(manifestPath, 'utf8');
    return iterStoreParseManifestRecord(modelKey, JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function iterStoreReadPinsSync(realRoot: string, modelKey: string): ReadPinsOutcome {
  const modelDir = iterStoreAssertWithinRealRoot(realRoot, join(realRoot, modelKey));
  const pinsPath = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, 'pins.json'));
  if (!existsSync(pinsPath)) {
    return { ok: true, pins: [] };
  }
  try {
    const st = lstatSync(pinsPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, pins: [] };
    }
    const parsed = JSON.parse(readFileSync(pinsPath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, pins: [] };
    }
    return { ok: true, pins: sanitizePersistedPins(parsed.pins) };
  } catch {
    return { ok: false, pins: [] };
  }
}

export async function iterStoreReadPinsAsync(
  realRoot: string,
  modelKey: string
): Promise<ReadPinsOutcome> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, modelKey));
  const pinsPath = await iterStoreAssertWithinRealRootAsync(realRoot, join(modelDir, 'pins.json'));
  try {
    const st = await lstat(pinsPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, pins: [] };
    }
    const raw = await readFile(pinsPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, pins: [] };
    }
    return { ok: true, pins: sanitizePersistedPins(parsed.pins) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { ok: true, pins: [] };
    }
    return { ok: false, pins: [] };
  }
}

export function iterStoreWritePinsSync(
  realRoot: string,
  modelKey: string,
  rawPins: unknown
): SpatialPin[] {
  const modelDir = iterStoreAssertWithinRealRoot(realRoot, join(realRoot, modelKey));
  const pins = sanitizePersistedPins(rawPins);
  const payload: StoredPinsFile = {
    schemaVersion: 1,
    modelKey,
    updatedAt: Date.now(),
    pins,
  };
  iterStoreWriteFileAtomic(realRoot, join(modelDir, 'pins.json'), JSON.stringify(payload, null, 2));
  return pins;
}

export async function iterStoreWritePinsAsync(
  realRoot: string,
  modelKey: string,
  rawPins: unknown
): Promise<SpatialPin[]> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, modelKey));
  const pins = sanitizePersistedPins(rawPins);
  const payload: StoredPinsFile = {
    schemaVersion: 1,
    modelKey,
    updatedAt: Date.now(),
    pins,
  };
  await iterStoreWriteFileAtomicAsync(
    realRoot,
    join(modelDir, 'pins.json'),
    JSON.stringify(payload, null, 2)
  );
  return pins;
}

export function iterStoreMetaToSummarySync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meta: StoredIterationMeta
): IterationSummary {
  let hasCachedMesh = false;
  if (
    meta.status === 'ok' &&
    meta.hasCachedMesh &&
    meta.meshFileName &&
    ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
  ) {
    hasCachedMesh = Boolean(
      iterStoreResolveExistingMeshPathSync(realRoot, meshSubdir, modelDir, meta.meshFileName)
    );
  }
  return iterStoreAssembleSummary(meta, hasCachedMesh);
}

export async function iterStoreMetaToSummaryAsync(
  realRoot: string,
  meshSubdir: 'items' | 'cache',
  modelDir: string,
  meta: StoredIterationMeta
): Promise<IterationSummary> {
  let hasCachedMesh = false;
  if (
    meta.status === 'ok' &&
    meta.hasCachedMesh &&
    meta.meshFileName &&
    ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
  ) {
    hasCachedMesh = Boolean(
      await iterStoreResolveExistingMeshPathAsync(realRoot, meshSubdir, modelDir, meta.meshFileName)
    );
  }
  return iterStoreAssembleSummary(meta, hasCachedMesh);
}

function iterStoreAssembleSummary(
  meta: StoredIterationMeta,
  hasCachedMesh: boolean
): IterationSummary {
  const summary: IterationSummary = {
    id: meta.id,
    index: meta.index,
    label: meta.label,
    timestamp: meta.timestamp,
    trigger: meta.trigger,
    status: meta.status,
    mode: meta.mode,
    depsSha256: meta.depsSha256,
    displayName: meta.displayName,
    hasCachedMesh,
  };
  if (meta.triangleCount !== undefined) {
    summary.triangleCount = meta.triangleCount;
  }
  if (meta.bounds) {
    summary.bounds = meta.bounds;
  }
  if (meta.errorSummary) {
    summary.errorSummary = meta.errorSummary;
  }
  if (meta.description) {
    summary.description = meta.description;
  }
  if (meta.parameterState) {
    summary.parameterState = meta.parameterState;
  }
  if (meta.parameterCount !== undefined) {
    summary.parameterCount = meta.parameterCount;
  }
  if (meta.parameterMetadataMissing) {
    summary.parameterMetadataMissing = true;
  }
  if (meta.triggeringPinCount !== undefined && meta.triggeringPinCount > 0) {
    summary.triggeringPinCount = meta.triggeringPinCount;
  }
  return summary;
}

export async function iterStoreReadManifestHeaderAsync(
  realRoot: string,
  dirModelKey: string,
  options?: { allowMismatchedModelKey?: boolean }
): Promise<StoredModelManifest | null> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, dirModelKey));
  const manifestPath = await iterStoreAssertWithinRealRootAsync(
    realRoot,
    join(modelDir, 'manifest.json')
  );
  try {
    const st = await lstat(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const raw = await readFile(manifestPath, 'utf8');
    return iterStoreParseManifestRecord(dirModelKey, JSON.parse(raw) as unknown, options);
  } catch {
    return null;
  }
}

function iterStoreParseMigrationMarker(
  expectedModelKey: string,
  parsed: unknown
): StoredModelMigrationMarker | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || obj.modelKey !== expectedModelKey) {
    return null;
  }
  const migratedAt =
    typeof obj.migratedAt === 'number' && Number.isFinite(obj.migratedAt) ? obj.migratedAt : 0;
  const clearedAt =
    typeof obj.clearedAt === 'number' && Number.isFinite(obj.clearedAt)
      ? obj.clearedAt
      : undefined;
  const migratedToWorkspaceRoot =
    typeof obj.migratedToWorkspaceRoot === 'string' && obj.migratedToWorkspaceRoot.trim().length > 0
      ? obj.migratedToWorkspaceRoot.trim()
      : undefined;
  const migratedToModelKey =
    typeof obj.migratedToModelKey === 'string' && /^[0-9a-f]{64}$/.test(obj.migratedToModelKey)
      ? obj.migratedToModelKey
      : undefined;
  return {
    schemaVersion: 1,
    modelKey: expectedModelKey,
    ...(migratedToWorkspaceRoot ? { migratedToWorkspaceRoot } : {}),
    ...(migratedToModelKey ? { migratedToModelKey } : {}),
    migratedAt,
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  };
}

export function iterStoreReadMigrationMarkerSync(
  realRoot: string,
  modelKey: string
): StoredModelMigrationMarker | null {
  try {
    const modelDir = iterStoreAssertWithinRealRoot(realRoot, join(realRoot, modelKey));
    const markerPath = iterStoreAssertWithinRealRoot(realRoot, join(modelDir, 'migration.json'));
    if (!existsSync(markerPath)) return null;
    const st = lstatSync(markerPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return iterStoreParseMigrationMarker(
      modelKey,
      JSON.parse(readFileSync(markerPath, 'utf8')) as unknown
    );
  } catch {
    return null;
  }
}

export async function iterStoreReadMigrationMarkerAsync(
  realRoot: string,
  modelKey: string
): Promise<StoredModelMigrationMarker | null> {
  try {
    const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, modelKey));
    const markerPath = await iterStoreAssertWithinRealRootAsync(
      realRoot,
      join(modelDir, 'migration.json')
    );
    const st = await lstat(markerPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = await readFile(markerPath, 'utf8');
    return iterStoreParseMigrationMarker(modelKey, JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export async function iterStoreWriteMigrationMarkerAsync(
  realRoot: string,
  modelKey: string,
  marker: StoredModelMigrationMarker
): Promise<void> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(realRoot, join(realRoot, modelKey));
  const markerPath = await iterStoreAssertWithinRealRootAsync(
    realRoot,
    join(modelDir, 'migration.json')
  );
  await iterStoreWriteFileAtomicAsync(
    realRoot,
    markerPath,
    JSON.stringify(marker, null, 2) + '\n'
  );
}

export function iterStoreReadBundleSourceCodeSync(
  realRoot: string,
  modelDir: string,
  itemsDir: string,
  meta: StoredIterationMeta,
  allowSourceFallback: boolean
): string | undefined {
  if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
    return undefined;
  }
  const bundlePath = join(itemsDir, meta.bundleFileName);
  if (!iterStoreIsRegularFile(realRoot, bundlePath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(iterStoreReadTextOrGzipSync(bundlePath)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (typeof parsed.sourceCode === 'string' && parsed.sourceCode.length > 0) {
      return parsed.sourceCode;
    }
    const entryFile =
      typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
        ? parsed.entryFile
        : meta.entryFile;
    const hydrated = iterStoreResolveExternalFilesSync({
      realRoot,
      modelDir,
      itemsDir,
      iterationId: meta.id,
      entryFile,
      parsed,
      allowSourceFallback,
    });
    return hydrated.sourceCode.length > 0 || hydrated.missingExternalFiles.length === 0
      ? hydrated.sourceCode
      : undefined;
  } catch {
    return undefined;
  }
}

export async function iterStoreReadBundleSourceCodeAsync(
  realRoot: string,
  modelDir: string,
  itemsDir: string,
  meta: StoredIterationMeta,
  allowSourceFallback: boolean
): Promise<string | undefined> {
  if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
    return undefined;
  }
  const bundlePath = join(itemsDir, meta.bundleFileName);
  if (!(await iterStoreIsRegularFileAsync(realRoot, bundlePath))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await iterStoreReadTextOrGzipAsync(bundlePath)) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (typeof parsed.sourceCode === 'string' && parsed.sourceCode.length > 0) {
      return parsed.sourceCode;
    }
    const entryFile =
      typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
        ? parsed.entryFile
        : meta.entryFile;
    const hydrated = await iterStoreResolveExternalFilesAsync({
      realRoot,
      modelDir,
      itemsDir,
      iterationId: meta.id,
      entryFile,
      parsed,
      allowSourceFallback,
    });
    return hydrated.sourceCode.length > 0 || hydrated.missingExternalFiles.length === 0
      ? hydrated.sourceCode
      : undefined;
  } catch {
    return undefined;
  }
}

