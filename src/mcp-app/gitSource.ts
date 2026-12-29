// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isValidGitRef } from '../shared/geometryDiff.ts';
import {
  buildIterationParameterSnapshot,
  normalizeIterationDescription,
} from '../shared/iterationHistory.ts';
import {
  extractDependencies,
  normalizeVirtualPath,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type { IterationSummary, WorkspaceFilePayload } from '../shared/protocol.ts';
import { defaultServerLogger } from './logger.ts';
import {
  MAX_BUNDLE_FILES,
  MAX_BUNDLE_SINGLE_FILE_BYTES,
  MAX_BUNDLE_TOTAL_BYTES,
  PATH_SEC_TEXT_EXTENSIONS,
  isWithinRealRootAsync,
  type LocalFileBundle,
} from './pathSecurity.ts';
import { computeDepsSha256 } from './wasmEngine.ts';
import {
  collectExternalLibraryFilesAsync,
  collectProjectFontsAsync,
  resolveCachedGitTopLevelAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';

const execFileAsync = promisify(execFile);

export const GIT_DEFAULT_TIMEOUT_MS = 5000;
export const GIT_SHOW_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export const MAX_GIT_FILE_CACHE_ENTRIES = 64;
export const MAX_GIT_FILE_CACHE_BYTES = 8 * 1024 * 1024;
export const MAX_GIT_BUNDLE_CACHE_ENTRIES = 32;
export const MAX_GIT_BUNDLE_CACHE_BYTES = 32 * 1024 * 1024;

interface CachedGitRefFile {
  content: string;
  commitSubject?: string;
  byteLength: number;
}

interface CachedGitRefBundle {
  entryFile: string;
  content: string;
  commitSubject?: string;
  files: WorkspaceFilePayload[];
  byteLength: number;
}

const gitRefFileCache = new Map<string, CachedGitRefFile>();
let gitRefFileCacheBytes = 0;

const gitRefBundleCache = new Map<string, CachedGitRefBundle>();
let gitRefBundleCacheBytes = 0;

let gitBundleCacheHits = 0;
let gitBundleCacheMisses = 0;

export function clearGitRefBundleCache(): void {
  gitRefFileCache.clear();
  gitRefFileCacheBytes = 0;
  gitRefBundleCache.clear();
  gitRefBundleCacheBytes = 0;
  gitBundleCacheHits = 0;
  gitBundleCacheMisses = 0;
}

export function getGitRefBundleCacheStats(): {
  bundleEntries: number;
  bundleBytes: number;
  fileEntries: number;
  fileBytes: number;
  hits: number;
  misses: number;
} {
  return {
    bundleEntries: gitRefBundleCache.size,
    bundleBytes: gitRefBundleCacheBytes,
    fileEntries: gitRefFileCache.size,
    fileBytes: gitRefFileCacheBytes,
    hits: gitBundleCacheHits,
    misses: gitBundleCacheMisses,
  };
}

function getCachedGitRefFile(key: string): CachedGitRefFile | undefined {
  const existing = gitRefFileCache.get(key);
  if (!existing) return undefined;
  gitRefFileCache.delete(key);
  gitRefFileCache.set(key, existing);
  return existing;
}

function putCachedGitRefFile(key: string, entry: CachedGitRefFile): void {
  if (entry.byteLength > MAX_GIT_FILE_CACHE_BYTES) return;
  const prev = gitRefFileCache.get(key);
  if (prev) {
    gitRefFileCacheBytes -= prev.byteLength;
    gitRefFileCache.delete(key);
  }
  while (
    gitRefFileCache.size >= MAX_GIT_FILE_CACHE_ENTRIES ||
    gitRefFileCacheBytes + entry.byteLength > MAX_GIT_FILE_CACHE_BYTES
  ) {
    const oldestKey = gitRefFileCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = gitRefFileCache.get(oldestKey);
    if (oldest) gitRefFileCacheBytes -= oldest.byteLength;
    gitRefFileCache.delete(oldestKey);
  }
  gitRefFileCache.set(key, entry);
  gitRefFileCacheBytes += entry.byteLength;
}

function getCachedGitRefBundle(key: string): CachedGitRefBundle | undefined {
  const existing = gitRefBundleCache.get(key);
  if (!existing) return undefined;
  gitRefBundleCache.delete(key);
  gitRefBundleCache.set(key, existing);
  return existing;
}

function putCachedGitRefBundle(key: string, entry: CachedGitRefBundle): void {
  if (entry.byteLength > MAX_GIT_BUNDLE_CACHE_BYTES) return;
  const prev = gitRefBundleCache.get(key);
  if (prev) {
    gitRefBundleCacheBytes -= prev.byteLength;
    gitRefBundleCache.delete(key);
  }
  while (
    gitRefBundleCache.size >= MAX_GIT_BUNDLE_CACHE_ENTRIES ||
    gitRefBundleCacheBytes + entry.byteLength > MAX_GIT_BUNDLE_CACHE_BYTES
  ) {
    const oldestKey = gitRefBundleCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = gitRefBundleCache.get(oldestKey);
    if (oldest) gitRefBundleCacheBytes -= oldest.byteLength;
    gitRefBundleCache.delete(oldestKey);
  }
  gitRefBundleCache.set(key, entry);
  gitRefBundleCacheBytes += entry.byteLength;
}

export type GitRefReadResult =
  | {
      ok: true;
      content: string;
      ref: string;
      commitSha?: string;
      cacheHit?: boolean;
      commitSubject?: string;
      repoRoot: string;
      repoRelPath: string;
    }
  | { ok: false; reason: string };

export interface GitRefBundleResult {
  ok: true;
  ref: string;
  commitSha?: string;
  cacheHit: boolean;
  label: string;
  content: string;
  commitSubject?: string;
  workspaceRoot: string;
  entryFile: string;
  files: WorkspaceFilePayload[];
  libraryFiles: WorkspaceFilePayload[];
  projectFonts: WorkspaceFilePayload[];
  warnings: string[];
}

export type GitRefBundleOutcome = GitRefBundleResult | { ok: false; reason: string };

export interface ResolvedGitHeadSummary {
  summary: IterationSummary;
  sourceCode: string;
  ref: string;
  commitSha?: string;
  workspaceRoot: string;
  entryFile: string;
  files: WorkspaceFilePayload[];
  libraryFiles: WorkspaceFilePayload[];
  projectFonts: WorkspaceFilePayload[];
  warnings: string[];
}

function gitIsTextExtension(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  for (const ext of PATH_SEC_TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves a Git ref (e.g. HEAD, HEAD~1, branch, tag, SHA) to its immutable 40-char commit SHA.
 */
export async function resolveGitCommitShaAsync(
  repoRoot: string,
  ref = 'HEAD',
  timeoutMs = GIT_DEFAULT_TIMEOUT_MS
): Promise<string | null> {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `${safeRef}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Non-blocking async Git subprocess helper returning the repository/workspace top-level directory
 * containing realEntryFile, or falling back to dirname(realEntryFile) when not in a Git repo.
 */
export async function resolveGitWorkspaceRootAsync(
  realEntryFile: string,
  timeoutMs = 3000
): Promise<string> {
  return await resolveWorkspaceRootAsync(realEntryFile, { gitTimeoutMs: timeoutMs });
}

/**
 * Reads a raw binary-safe Buffer from `git show <ref>:<repoRelPath>`.
 */
export async function readBufferAtGitRefAsync(
  repoRoot: string,
  repoRelPath: string,
  ref = 'HEAD',
  timeoutMs = GIT_DEFAULT_TIMEOUT_MS
): Promise<Buffer | null> {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return null;
  }
  const cleanRel = normalizeVirtualPath(repoRelPath);
  if (!cleanRel) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('git', ['show', `${safeRef}:${cleanRel}`], {
      cwd: repoRoot,
      encoding: 'buffer',
      timeout: timeoutMs,
      maxBuffer: GIT_SHOW_MAX_BUFFER_BYTES,
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch {
    return null;
  }
}

/**
 * Non-blocking async Git file reader for a validated Git ref (default: HEAD),
 * cached by immutable commit SHA so repeat lookups avoid redundant `git show` / `git log` calls.
 */
export async function readFileAtGitRefAsync(
  absFilePath: string,
  ref = 'HEAD',
  timeoutMs = GIT_DEFAULT_TIMEOUT_MS
): Promise<GitRefReadResult> {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return { ok: false, reason: `Invalid Git ref: "${safeRef}"` };
  }

  let realFile: string;
  try {
    realFile = await realpath(absFilePath);
  } catch {
    return { ok: false, reason: `OpenSCAD file not found: "${absFilePath}"` };
  }

  const fileDir = dirname(realFile);
  const repoRoot = await resolveCachedGitTopLevelAsync(fileDir, timeoutMs);
  if (!repoRoot) {
    return { ok: false, reason: 'This .scad file is not inside a Git repository.' };
  }

  const relPosix = relative(repoRoot, realFile).replace(/\\/g, '/');
  if (!relPosix || relPosix.startsWith('..')) {
    return { ok: false, reason: 'File path could not be resolved inside the Git repository.' };
  }

  const commitSha = await resolveGitCommitShaAsync(repoRoot, safeRef, timeoutMs);
  const gitObjectRef = commitSha ?? safeRef;
  const fileCacheKey = commitSha ? `${repoRoot}\0${commitSha}\0${relPosix}` : null;

  if (fileCacheKey) {
    const cachedFile = getCachedGitRefFile(fileCacheKey);
    if (cachedFile) {
      return {
        ok: true,
        content: cachedFile.content,
        ref: safeRef,
        commitSha: commitSha ?? undefined,
        cacheHit: true,
        repoRoot,
        repoRelPath: relPosix,
        ...(cachedFile.commitSubject ? { commitSubject: cachedFile.commitSubject } : {}),
      };
    }
  }

  const rawBuf = await readBufferAtGitRefAsync(repoRoot, relPosix, gitObjectRef, timeoutMs);
  if (!rawBuf) {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${safeRef}.`,
    };
  }
  const content = rawBuf.toString('utf8');

  let commitSubject: string | undefined;
  try {
    const { stdout: subj } = await execFileAsync(
      'git',
      ['log', '-1', '--format=%s', gitObjectRef, '--', relPosix],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
      }
    );
    commitSubject = normalizeIterationDescription(subj.trim());
  } catch (err) {
    defaultServerLogger.debug('Optional Git commit subject lookup skipped', {
      component: 'gitSource',
      ref: safeRef,
      error: err,
    });
  }

  if (fileCacheKey) {
    putCachedGitRefFile(fileCacheKey, {
      content,
      commitSubject,
      byteLength: Buffer.byteLength(content, 'utf8'),
    });
  }

  return {
    ok: true,
    content,
    ref: safeRef,
    ...(commitSha ? { commitSha } : {}),
    cacheHit: false,
    repoRoot,
    repoRelPath: relPosix,
    ...(commitSubject ? { commitSubject } : {}),
  };
}

/**
 * Binary-safe transitive Git-ref bundle loader with immutable commit-SHA LRU caching:
 * Checks out ONLY the requested revision and its transitive dependencies on demand,
 * caching pure-Git bundles by `(repoRoot, commitSha, workspaceRoot, entryFile)` so
 * already-checked-out revisions are served immediately without re-running `git show`.
 */
export async function loadGitRefBundleAsync(
  absFilePath: string,
  ref = 'HEAD',
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'> & { workspaceRoot?: string }
): Promise<GitRefBundleOutcome> {
  const safeRef = ref.trim() || 'HEAD';
  if (!isValidGitRef(safeRef)) {
    return { ok: false, reason: `Invalid Git ref: "${safeRef}"` };
  }

  let realFile: string;
  try {
    realFile = await realpath(absFilePath);
  } catch {
    return { ok: false, reason: `OpenSCAD file not found: "${absFilePath}"` };
  }

  const workspaceRoot =
    preloadedLocalBundle?.workspaceRoot ?? (await resolveWorkspaceRootAsync(realFile));
  const entryFile = normalizeVirtualPath(relative(workspaceRoot, realFile).replace(/\\/g, '/'));
  if (!entryFile) {
    return { ok: false, reason: 'Entry file could not be resolved inside workspace root.' };
  }

  const repoRoot = await resolveCachedGitTopLevelAsync(dirname(realFile), GIT_DEFAULT_TIMEOUT_MS);
  if (!repoRoot) {
    return { ok: false, reason: 'This .scad file is not inside a Git repository.' };
  }

  const commitSha = await resolveGitCommitShaAsync(repoRoot, safeRef, GIT_DEFAULT_TIMEOUT_MS);
  const bundleCacheKey = commitSha
    ? `${repoRoot}\0${commitSha}\0${workspaceRoot}\0${entryFile}`
    : null;

  if (bundleCacheKey) {
    const cachedBundle = getCachedGitRefBundle(bundleCacheKey);
    if (cachedBundle) {
      gitBundleCacheHits += 1;
      const clonedFiles: WorkspaceFilePayload[] = cachedBundle.files.map((f) => ({ ...f }));
      const [extLibs, projectFonts] = await Promise.all([
        collectExternalLibraryFilesAsync(clonedFiles, workspaceRoot),
        collectProjectFontsAsync(workspaceRoot, dirname(realFile)),
      ]);
      return {
        ok: true,
        ref: safeRef,
        commitSha: commitSha ?? undefined,
        cacheHit: true,
        label: safeRef === 'HEAD' ? 'HEAD' : safeRef,
        content: cachedBundle.content,
        ...(cachedBundle.commitSubject ? { commitSubject: cachedBundle.commitSubject } : {}),
        workspaceRoot,
        entryFile: cachedBundle.entryFile,
        files: clonedFiles,
        libraryFiles: extLibs.libraryFiles,
        projectFonts,
        warnings: [...extLibs.warnings],
      };
    }
  }

  gitBundleCacheMisses += 1;
  const gitRes = await readFileAtGitRefAsync(absFilePath, commitSha ?? safeRef);
  if (!gitRes.ok) {
    return gitRes;
  }

  const gitObjectRef = gitRes.commitSha ?? commitSha ?? gitRes.ref;

  // Determine how workspaceRoot relates to repoRoot (normally identical, or workspaceRoot is inside repoRoot)
  const wsInRepoRel = relative(gitRes.repoRoot, workspaceRoot).replace(/\\/g, '/');
  const workspaceInsideRepo =
    wsInRepoRel === '' || (!wsInRepoRel.startsWith('..') && !wsInRepoRel.startsWith('/'));

  const toRepoRel = (virtualWorkspaceRel: string): string | null => {
    const safeVirtual = normalizeVirtualPath(virtualWorkspaceRel);
    if (!safeVirtual) return null;
    if (!workspaceInsideRepo) {
      return null;
    }
    const combined = wsInRepoRel ? posix.join(wsInRepoRel, safeVirtual) : safeVirtual;
    return normalizeVirtualPath(combined);
  };

  interface GitQueueItem {
    virtualPath: string;
    repoRelPath: string | null;
    prefetchedText?: string;
    prefetchedBuf?: Buffer;
  }

  const files: WorkspaceFilePayload[] = [];
  const warnings: string[] = [];
  const visited = new Set<string>();
  const warnedUntracked = new Set<string>();
  let totalBytes = 0;

  const queue: GitQueueItem[] = [
    {
      virtualPath: entryFile,
      repoRelPath: gitRes.repoRelPath,
      prefetchedText: gitRes.content,
    },
  ];

  while (queue.length > 0 && files.length < MAX_BUNDLE_FILES) {
    const item = queue.shift()!;
    if (visited.has(item.virtualPath)) {
      continue;
    }

    let textContent: string | undefined;
    let payload: WorkspaceFilePayload | undefined;
    let byteLen = 0;

    if (item.prefetchedText !== undefined) {
      textContent = item.prefetchedText;
      byteLen = Buffer.byteLength(textContent, 'utf8');
      payload = { path: item.virtualPath, content: textContent, encoding: 'utf8' };
    } else {
      const buf =
        item.prefetchedBuf !== undefined
          ? item.prefetchedBuf
          : item.repoRelPath
            ? await readBufferAtGitRefAsync(gitRes.repoRoot, item.repoRelPath, gitObjectRef)
            : null;

      if (buf !== null) {
        if (buf.byteLength > MAX_BUNDLE_SINGLE_FILE_BYTES) {
          warnings.push(
            `Skipped Git ${gitRes.ref} dependency "${item.virtualPath}" (${buf.byteLength} bytes exceeds ${MAX_BUNDLE_SINGLE_FILE_BYTES}-byte limit).`
          );
          continue;
        }
        if (totalBytes + buf.byteLength > MAX_BUNDLE_TOTAL_BYTES) {
          warnings.push(
            `Git ${gitRes.ref} dependency bundle reached ${MAX_BUNDLE_TOTAL_BYTES}-byte cap while reading "${item.virtualPath}".`
          );
          break;
        }
        byteLen = buf.byteLength;
        if (gitIsTextExtension(item.virtualPath)) {
          textContent = buf.toString('utf8');
          payload = { path: item.virtualPath, content: textContent, encoding: 'utf8' };
        } else {
          payload = { path: item.virtualPath, content: buf.toString('base64'), encoding: 'base64' };
        }
      } else {
        // Not tracked at <ref>. Check if it exists in the local workspace (untracked working-tree file).
        const localCandidate = resolve(workspaceRoot, item.virtualPath);
        const contained = await isWithinRealRootAsync(workspaceRoot, localCandidate);
        if (contained) {
          try {
            const st = await stat(contained.realPath);
            if (st.isFile() && st.size <= MAX_BUNDLE_SINGLE_FILE_BYTES && totalBytes + st.size <= MAX_BUNDLE_TOTAL_BYTES) {
              const localBuf = await readFile(contained.realPath);
              byteLen = localBuf.byteLength;
              if (gitIsTextExtension(item.virtualPath)) {
                textContent = localBuf.toString('utf8');
                payload = { path: item.virtualPath, content: textContent, encoding: 'utf8' };
              } else {
                payload = {
                  path: item.virtualPath,
                  content: localBuf.toString('base64'),
                  encoding: 'base64',
                };
              }
              if (!warnedUntracked.has(item.virtualPath)) {
                warnedUntracked.add(item.virtualPath);
                warnings.push(
                  `Dependency "${item.virtualPath}" is untracked at Git ${safeRef}; falling back to working-tree file.`
                );
              }
            }
          } catch (err) {
            defaultServerLogger.debug('Skipped unreadable untracked Git dependency fallback', {
              component: 'gitSource',
              file: item.virtualPath,
              error: err,
            });
          }
        }
        if (!payload) {
          // May be an external OPENSCADPATH library (e.g. BOSL2/std.scad); handled below
          continue;
        }
      }
    }

    visited.add(item.virtualPath);
    totalBytes += byteLen;
    files.push(payload);

    if (textContent !== undefined && item.virtualPath.toLowerCase().endsWith('.scad')) {
      const currVirtualDir = item.virtualPath.includes('/')
        ? item.virtualPath.slice(0, item.virtualPath.lastIndexOf('/'))
        : '';
      for (const dep of extractDependencies(textContent)) {
        const cleanDep = dep.path.trim().replace(/\\/g, '/');
        if (!cleanDep) continue;

        const candidates: string[] = [];
        const relFromCurr = normalizeVirtualPath(
          currVirtualDir ? `${currVirtualDir}/${cleanDep}` : cleanDep
        );
        if (relFromCurr) candidates.push(relFromCurr);
        const relFromRoot = normalizeVirtualPath(cleanDep);
        if (relFromRoot && !candidates.includes(relFromRoot)) {
          candidates.push(relFromRoot);
        }

        // Enqueue the first candidate that exists at <ref> or in local workspace
        let matched = false;
        for (const candVirtual of candidates) {
          if (visited.has(candVirtual)) {
            matched = true;
            break;
          }
          const candRepoRel = toRepoRel(candVirtual);
          if (candRepoRel) {
            const probe = await readBufferAtGitRefAsync(gitRes.repoRoot, candRepoRel, gitObjectRef);
            if (probe !== null) {
              queue.push({
                virtualPath: candVirtual,
                repoRelPath: candRepoRel,
                prefetchedBuf: probe,
              });
              matched = true;
              break;
            }
          }
        }

        if (!matched) {
          for (const candVirtual of candidates) {
            if (visited.has(candVirtual)) break;
            const localCand = resolve(workspaceRoot, candVirtual);
            const contained = await isWithinRealRootAsync(workspaceRoot, localCand);
            if (contained) {
              try {
                const st = await stat(contained.realPath);
                if (st.isFile()) {
                  queue.push({
                    virtualPath: candVirtual,
                    repoRelPath: toRepoRel(candVirtual),
                  });
                  break;
                }
              } catch {
                // Missing locally too; external library loader may satisfy it
              }
            }
          }
        }
      }
    }
  }

  // Cache pure-Git bundles by immutable commit SHA (skip caching if mutable untracked fallbacks were used)
  const resolvedSha = gitRes.commitSha ?? commitSha ?? undefined;
  const resolvedCacheKey = resolvedSha
    ? `${gitRes.repoRoot}\0${resolvedSha}\0${workspaceRoot}\0${entryFile}`
    : null;
  if (resolvedSha && resolvedCacheKey && warnedUntracked.size === 0 && warnings.length === 0) {
    putCachedGitRefBundle(resolvedCacheKey, {
      entryFile,
      content: gitRes.content,
      commitSubject: gitRes.commitSubject,
      files: files.map((f) => ({ ...f })),
      byteLength: totalBytes,
    });
  }

  const [extLibs, projectFonts] = await Promise.all([
    collectExternalLibraryFilesAsync(files, workspaceRoot),
    collectProjectFontsAsync(workspaceRoot, dirname(realFile)),
  ]);
  if (extLibs.warnings.length > 0) {
    warnings.push(...extLibs.warnings);
  }

  return {
    ok: true,
    ref: safeRef,
    ...(resolvedSha ? { commitSha: resolvedSha } : {}),
    cacheHit: false,
    label: safeRef === 'HEAD' ? 'HEAD' : safeRef,
    content: gitRes.content,
    ...(gitRes.commitSubject ? { commitSubject: gitRes.commitSubject } : {}),
    workspaceRoot,
    entryFile,
    files,
    libraryFiles: extLibs.libraryFiles,
    projectFonts,
    warnings,
  };
}

/**
 * Resolves the lightweight synthetic Git HEAD timeline baseline summary WITHOUT eagerly checking out
 * all transitive dependencies. Full dependency checkout happens strictly on demand when HEAD is
 * actually diffed, inspected, or restored (and is then cached by immutable commit SHA).
 */
export async function resolveGitHeadSummaryAsync(
  absFilePath: string | undefined,
  displayName: string,
  defaultMode: '3d' | '2d',
  ref = 'HEAD',
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'> & { workspaceRoot?: string }
): Promise<ResolvedGitHeadSummary | null> {
  if (!absFilePath || !existsSync(absFilePath)) {
    return null;
  }
  const gitRes = await readFileAtGitRefAsync(absFilePath, ref);
  if (!gitRes.ok) {
    return null;
  }

  const realFile = await realpath(absFilePath);
  const workspaceRoot =
    preloadedLocalBundle?.workspaceRoot ?? (await resolveWorkspaceRootAsync(realFile));
  const entryFile =
    normalizeVirtualPath(relative(workspaceRoot, realFile).replace(/\\/g, '/')) || displayName;

  // Reuse cached full bundle if HEAD was already checked out earlier, otherwise keep lightweight entry-only summary
  const bundleCacheKey = gitRes.commitSha
    ? `${gitRes.repoRoot}\0${gitRes.commitSha}\0${workspaceRoot}\0${entryFile}`
    : null;
  const cachedFullBundle = bundleCacheKey ? getCachedGitRefBundle(bundleCacheKey) : undefined;
  const summaryFiles: WorkspaceFilePayload[] = cachedFullBundle
    ? cachedFullBundle.files.map((f) => ({ ...f }))
    : [{ path: entryFile, content: gitRes.content, encoding: 'utf8' }];

  const headDepsSha256 = computeDepsSha256({
    entryFile,
    files: summaryFiles,
    overrides: {},
  });

  const headDescription =
    normalizeIterationDescription(gitRes.commitSubject) ??
    `Git ${gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref} baseline`;
  const headParameters = parseCustomizerParameters(gitRes.content);
  const { parameterState: headParamState } = buildIterationParameterSnapshot(headParameters, {});

  return {
    summary: {
      id: 'git_head',
      index: 0,
      label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
      timestamp: 0,
      trigger: 'git_head',
      status: 'ok',
      mode: defaultMode,
      depsSha256: headDepsSha256,
      displayName,
      description: headDescription,
      parameterState: headParamState,
      parameterCount: Object.keys(headParamState).length,
      hasCachedMesh: Boolean(cachedFullBundle),
    },
    sourceCode: gitRes.content,
    ref: gitRes.ref,
    ...(gitRes.commitSha ? { commitSha: gitRes.commitSha } : {}),
    workspaceRoot,
    entryFile,
    files: summaryFiles,
    libraryFiles: [],
    projectFonts: [],
    warnings: [],
  };
}
