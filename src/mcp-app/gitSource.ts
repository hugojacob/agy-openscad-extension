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

export type GitRefReadResult =
  | {
      ok: true;
      content: string;
      ref: string;
      commitSubject?: string;
      repoRoot: string;
      repoRelPath: string;
    }
  | { ok: false; reason: string };

export interface GitRefBundleResult {
  ok: true;
  ref: string;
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
 * Non-blocking async Git file reader for a validated Git ref (default: HEAD).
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

  const rawBuf = await readBufferAtGitRefAsync(repoRoot, relPosix, safeRef, timeoutMs);
  if (!rawBuf) {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${safeRef}.`,
    };
  }
  const content = rawBuf.toString('utf8');

  let commitSubject: string | undefined;
  try {
    const { stdout: subj } = await execFileAsync('git', ['log', '-1', '--format=%s', safeRef], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    commitSubject = normalizeIterationDescription(subj.trim());
  } catch (err) {
    defaultServerLogger.debug('Optional Git commit subject lookup skipped', {
      component: 'gitSource',
      ref: safeRef,
      error: err,
    });
  }

  return {
    ok: true,
    content,
    ref: safeRef,
    repoRoot,
    repoRelPath: relPosix,
    ...(commitSubject ? { commitSubject } : {}),
  };
}

/**
 * Binary-safe transitive Git-ref bundle loader:
 * Recursively walks `extractDependencies()` starting from the entry `.scad` file at `<ref>`,
 * reading every referenced dependency (including binary `.stl`/`.3mf`/`.png`/`.dxf` assets)
 * via raw `Buffer` from `git show <ref>:<repoRelPath>` with clear notices for untracked deps.
 */
export async function loadGitRefBundleAsync(
  absFilePath: string,
  ref = 'HEAD',
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'> & { workspaceRoot?: string }
): Promise<GitRefBundleOutcome> {
  const gitRes = await readFileAtGitRefAsync(absFilePath, ref);
  if (!gitRes.ok) {
    return gitRes;
  }

  const realFile = await realpath(absFilePath);
  const workspaceRoot =
    preloadedLocalBundle?.workspaceRoot ?? (await resolveWorkspaceRootAsync(realFile));

  // Determine how workspaceRoot relates to repoRoot (normally identical, or workspaceRoot is inside repoRoot)
  const wsInRepoRel = relative(gitRes.repoRoot, workspaceRoot).replace(/\\/g, '/');
  const workspaceInsideRepo =
    wsInRepoRel === '' || (!wsInRepoRel.startsWith('..') && !wsInRepoRel.startsWith('/'));

  const entryFile = normalizeVirtualPath(relative(workspaceRoot, realFile).replace(/\\/g, '/'));
  if (!entryFile) {
    return { ok: false, reason: 'Entry file could not be resolved inside workspace root.' };
  }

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
            ? await readBufferAtGitRefAsync(gitRes.repoRoot, item.repoRelPath, gitRes.ref)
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
                  `Dependency "${item.virtualPath}" is untracked at Git ${gitRes.ref}; falling back to working-tree file.`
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
            const probe = await readBufferAtGitRefAsync(gitRes.repoRoot, candRepoRel, gitRes.ref);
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

  const [extLibs, projectFonts] = await Promise.all([
    collectExternalLibraryFilesAsync(files, workspaceRoot),
    collectProjectFontsAsync(workspaceRoot, dirname(realFile)),
  ]);
  if (extLibs.warnings.length > 0) {
    warnings.push(...extLibs.warnings);
  }

  return {
    ok: true,
    ref: gitRes.ref,
    label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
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
 * Resolves the synthetic Git HEAD timeline baseline summary using the unified async Git bundle loader.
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
  const gitBundle = await loadGitRefBundleAsync(absFilePath, ref, preloadedLocalBundle);
  if (!gitBundle.ok) {
    return null;
  }

  const headDepsSha256 = computeDepsSha256({
    entryFile: gitBundle.entryFile,
    files: gitBundle.files,
    libraryFiles: gitBundle.libraryFiles,
    projectFonts: gitBundle.projectFonts,
    overrides: {},
  });

  const headDescription =
    normalizeIterationDescription(gitBundle.commitSubject) ??
    `Git ${gitBundle.ref === 'HEAD' ? 'HEAD' : gitBundle.ref} baseline`;
  const headParameters = parseCustomizerParameters(gitBundle.content);
  const { parameterState: headParamState } = buildIterationParameterSnapshot(headParameters, {});

  return {
    summary: {
      id: 'git_head',
      index: 0,
      label: gitBundle.ref === 'HEAD' ? 'HEAD' : gitBundle.ref,
      timestamp: 0,
      trigger: 'git_head',
      status: 'ok',
      mode: defaultMode,
      depsSha256: headDepsSha256,
      displayName,
      description: headDescription,
      parameterState: headParamState,
      parameterCount: Object.keys(headParamState).length,
      hasCachedMesh: false,
    },
    sourceCode: gitBundle.content,
    ref: gitBundle.ref,
    workspaceRoot: gitBundle.workspaceRoot,
    entryFile: gitBundle.entryFile,
    files: gitBundle.files,
    libraryFiles: gitBundle.libraryFiles,
    projectFonts: gitBundle.projectFonts,
    warnings: gitBundle.warnings,
  };
}
