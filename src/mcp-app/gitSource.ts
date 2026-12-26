// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, relative } from 'node:path';
import { promisify } from 'node:util';
import { isValidGitRef } from '../shared/geometryDiff.ts';
import {
  buildIterationParameterSnapshot,
  normalizeIterationDescription,
} from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type { IterationSummary, WorkspaceFilePayload } from '../shared/protocol.ts';
import {
  collectLocalFileBundle,
  isWithinRealRootAsync,
  type LocalFileBundle,
} from './pathSecurity.ts';
import { computeDepsSha256 } from './wasmEngine.ts';

const execFileAsync = promisify(execFile);

export const GIT_DEFAULT_TIMEOUT_MS = 5000;
export const GIT_SHOW_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export type GitRefReadResult =
  | { ok: true; content: string; ref: string; commitSubject?: string }
  | { ok: false; reason: string };

export interface GitRefBundleResult {
  ok: true;
  ref: string;
  label: string;
  content: string;
  commitSubject?: string;
  entryFile: string;
  files: WorkspaceFilePayload[];
}

export type GitRefBundleOutcome = GitRefBundleResult | { ok: false; reason: string };

export interface ResolvedGitHeadSummary {
  summary: IterationSummary;
  sourceCode: string;
  ref: string;
  entryFile: string;
  files: WorkspaceFilePayload[];
}

/**
 * Non-blocking async Git subprocess helper returning the repository top-level directory
 * containing realEntryFile, or falling back to dirname(realEntryFile) when not in a Git repo.
 */
export async function resolveGitWorkspaceRootAsync(
  realEntryFile: string,
  timeoutMs = 3000
): Promise<string> {
  const entryDir = dirname(realEntryFile);
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: entryDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const gitTop = await realpath(stdout.trim());
    if (await isWithinRealRootAsync(gitTop, realEntryFile)) {
      return gitTop;
    }
  } catch {
    // Not inside a Git repository; contain strictly inside the entry file's directory
  }
  return entryDir;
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
  let repoRoot: string;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: fileDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    repoRoot = await realpath(stdout.trim());
  } catch {
    return { ok: false, reason: 'This .scad file is not inside a Git repository.' };
  }

  const relPosix = relative(repoRoot, realFile).replace(/\\/g, '/');
  if (!relPosix || relPosix.startsWith('..')) {
    return { ok: false, reason: 'File path could not be resolved inside the Git repository.' };
  }

  try {
    const { stdout: content } = await execFileAsync('git', ['show', `${safeRef}:${relPosix}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: GIT_SHOW_MAX_BUFFER_BYTES,
    });

    let commitSubject: string | undefined;
    try {
      const { stdout: subj } = await execFileAsync('git', ['log', '-1', '--format=%s', safeRef], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
      });
      commitSubject = normalizeIterationDescription(subj.trim());
    } catch {
      // Optional commit subject metadata
    }

    return { ok: true, content, ref: safeRef, ...(commitSubject ? { commitSubject } : {}) };
  } catch {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${safeRef}.`,
    };
  }
}

/**
 * Unified Git-ref bundle loader replacing duplicated assembly across timeline metadata,
 * diff_openscad, diff_iterations/get_iteration (git_head), and historical exports.
 */
export async function loadGitRefBundleAsync(
  absFilePath: string,
  ref = 'HEAD',
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'>
): Promise<GitRefBundleOutcome> {
  const gitRes = await readFileAtGitRefAsync(absFilePath, ref);
  if (!gitRes.ok) {
    return gitRes;
  }

  let entryFile = basename(absFilePath) || 'main.scad';
  let files: WorkspaceFilePayload[];

  if (preloadedLocalBundle) {
    entryFile = preloadedLocalBundle.entryFile;
    files = preloadedLocalBundle.files.map((f) =>
      f.path === entryFile ? { ...f, content: gitRes.content, encoding: 'utf8' as const } : f
    );
  } else {
    try {
      const localBundle = await collectLocalFileBundle(absFilePath);
      entryFile = localBundle.entryFile;
      files = localBundle.files.map((f) =>
        f.path === entryFile ? { ...f, content: gitRes.content, encoding: 'utf8' as const } : f
      );
    } catch {
      files = [{ path: entryFile, content: gitRes.content, encoding: 'utf8' }];
    }
  }

  return {
    ok: true,
    ref: gitRes.ref,
    label: gitRes.ref === 'HEAD' ? 'HEAD' : gitRes.ref,
    content: gitRes.content,
    ...(gitRes.commitSubject ? { commitSubject: gitRes.commitSubject } : {}),
    entryFile,
    files,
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
  preloadedLocalBundle?: Pick<LocalFileBundle, 'entryFile' | 'files'>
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
    entryFile: gitBundle.entryFile,
    files: gitBundle.files,
  };
}
