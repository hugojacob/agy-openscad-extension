// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeFileAtomicSafe, writeFileAtomicSafeAsync } from './atomicFs.ts';
import { isValidModelKey, type ExternalIterationFileRef } from './iterationStore.ts';
import { defaultServerLogger, type ServerLogger } from './logger.ts';
import type { WorkspaceFilePayload } from '../shared/protocol.ts';
import {
  clearWorkspaceDepsCaches,
  resolveCachedGitTopLevelAsync,
} from './workspaceDeps.ts';

const wsHistExecFileAsync = promisify(execFile);

export const WORKSPACE_HISTORY_DIR_NAME = '.openscad_history';
export const WORKSPACE_HISTORY_README_NAME = 'README.md';
export const WORKSPACE_HISTORY_GIT_TIMEOUT_MS = 10_000;
const WORKSPACE_HISTORY_INDEX_MAX_ENTRIES = 512;

export const WORKSPACE_HISTORY_README_CONTENT = `# OpenSCAD 3D Preview Design History (\`.openscad_history/\`)

This directory is managed automatically by the **OpenSCAD 3D Preview** plugin for Google Antigravity.
It stores per-model design revision history, parameter snapshots, spatial pins, and local render caches so you can inspect, diff, and restore earlier iterations of your \`.scad\` models directly in the previewer.

## Directory Structure

\`\`\`text
.openscad_history/
├── README.md                              # This documentation file
└── <modelKey>/                            # SHA-256 hash of the canonical .scad file path
    ├── manifest.json                      # Ordered revision timeline (v1..vN), bounds & parameter summaries
    ├── pins.json                          # Untracked local draft pins active in the viewer
    ├── source/
    │   └── <entryFile> (+ deps)           # Tracked .scad & dependency files (stable paths for native git diff)
    ├── items/
    │   ├── <iterId>.bundle.json           # Tracked metadata JSON (params, overrides, logs, triggeringPins — no .scad)
    │   └── <iterId>/                      # Untracked local per-iteration .scad snapshot (instant disk diff & checkout)
    └── cache/
        └── <iterId>.<off|svg>.gz          # Untracked local rendered mesh cache (regenerated on demand)
\`\`\`

## How Git Integration Works

- **Workspace Git repository**: If this workspace was not already inside a Git repository, the plugin initializes one automatically (\`git init\`). If a Git repository already existed, the plugin reuses it.
- **Local exclude (\`.git/info/exclude\`)**: The plugin adds \`.openscad_history/\` to \`.git/info/exclude\` (local to this clone — your tracked \`.gitignore\` is never modified) so untracked draft \`pins.json\`, local per-iteration snapshots in \`items/<iterId>/\`, and derived mesh caches under \`cache/\` never clutter \`git status\`.
- **Current-branch history commits (model changes only)**: The plugin commits **only** when a successful iteration actually changes the model (or when history is migrated/cleared), staging \`README.md\`, \`manifest.json\`, \`source/**\`, and \`items/*.bundle.json\` on the current branch via an isolated temporary Git index. Your own working-tree \`.scad\` edits and staged files in \`.git/index\` are never touched or committed automatically.
- **Readable \`.scad\` files outside JSON**: Your \`.scad\` source and dependency files are stored as plain files in \`source/\` (modified in place per commit so \`git log -p\` and \`git show\` produce clean line-by-line diffs) and kept out of \`items/*.bundle.json\`. Adding or editing spatial pins does **not** create Git commits; instead, the active pins that triggered a modification are stored in that iteration's \`items/<iterId>.bundle.json\` (\`triggeringPins\`).
- **Plain UTF-8 JSON metadata (no \`.gz\`)**: Metadata in \`items/*.bundle.json\` is stored as uncompressed UTF-8 JSON because Git already zlib-compresses and delta-packs plain text efficiently across commits. Derived 3D/2D render meshes in \`cache/\` remain untracked and gzipped on local disk and are regenerated automatically if deleted.

## Useful Commands

- View line-by-line \`.scad\` history diffs: \`git log -p -- .openscad_history/<modelKey>/source/\`
- Diff two saved revisions directly on disk: \`diff -u .openscad_history/<modelKey>/items/<iterA>/<file>.scad .openscad_history/<modelKey>/items/<iterB>/<file>.scad\`
- Inspect a revision's metadata & \`triggeringPins\`: open \`.openscad_history/<modelKey>/items/<iterId>.bundle.json\`
- Clear local render caches safely: remove \`.openscad_history/<modelKey>/cache/\` (rebuilt lazily on demand)
`;

export interface EnsureWorkspaceGitRepoResult {
  ok: boolean;
  repoRoot?: string;
  workspaceRoot?: string;
  gitCommonDir?: string;
  historyDir?: string;
  createdRepo?: boolean;
  reason?: string;
}

export interface CommitWorkspaceHistoryResult {
  ok: boolean;
  committed: boolean;
  commitSha?: string;
  repoRoot?: string;
  createdRepo?: boolean;
  reason?: string;
}

export interface WorkspaceHistoryIndexEntry {
  workspaceRoot: string;
  filePath?: string;
  updatedAt: number;
}

const wsHistCommitQueues = new Map<string, Promise<unknown>>();

function enqueuePerRepoCommit<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
  const prev = wsHistCommitQueues.get(repoRoot) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = next.finally(() => {
    if (wsHistCommitQueues.get(repoRoot) === cleanup) {
      wsHistCommitQueues.delete(repoRoot);
    }
  });
  wsHistCommitQueues.set(repoRoot, cleanup);
  return next;
}

async function wsHistRunGit(
  cwd: string,
  args: string[],
  timeoutMs = WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; code?: number; message: string }> {
  try {
    const { stdout, stderr } = await wsHistExecFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      ...(env ? { env } : {}),
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stderr?: string; message?: string };
    return {
      ok: false,
      code: typeof e.code === 'number' ? e.code : undefined,
      message: (e.stderr?.trim() || e.message || String(err)).slice(0, 500),
    };
  }
}

async function resolveGitCommonDirAsync(repoRoot: string): Promise<string | null> {
  const res = await wsHistRunGit(repoRoot, ['rev-parse', '--git-common-dir']);
  if (!res.ok) return null;
  const raw = res.stdout.trim();
  if (!raw) return null;
  const resolved = isAbsolute(raw) ? raw : resolve(repoRoot, raw);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function ensureGitInfoExcludeAsync(
  gitCommonDir: string,
  logger: ServerLogger
): Promise<void> {
  const infoDir = join(gitCommonDir, 'info');
  const excludePath = join(infoDir, 'exclude');
  const pattern = `${WORKSPACE_HISTORY_DIR_NAME}/`;

  try {
    try {
      const infoSt = await lstat(infoDir);
      if (infoSt.isSymbolicLink() || !infoSt.isDirectory()) {
        logger.warn('Skipping non-directory or symlinked .git/info path', {
          component: 'workspaceHistoryGit',
          infoDir,
        });
        return;
      }
    } catch (infoErr) {
      const infoCode = (infoErr as { code?: string }).code;
      if (infoCode === 'ENOENT') {
        await mkdir(infoDir, { recursive: true });
      } else {
        throw infoErr;
      }
    }
    let existing = '';
    try {
      const st = await lstat(excludePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        logger.warn('Skipping non-regular .git/info/exclude path', {
          component: 'workspaceHistoryGit',
          excludePath,
        });
        return;
      }
      existing = await readFile(excludePath, 'utf8');
    } catch (readErr) {
      const code = (readErr as { code?: string }).code;
      if (code !== 'ENOENT') {
        throw readErr;
      }
    }

    const hasPattern = existing
      .split(/\r?\n/)
      .some((line) => line.trim() === pattern || line.trim() === WORKSPACE_HISTORY_DIR_NAME);
    if (hasPattern) {
      return;
    }

    const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '' : '\n';
    const nextContent =
      `${existing}${prefix}# OpenSCAD 3D Preview Antigravity plugin history\n${pattern}\n`;
    const realGitCommonDir = await realpath(gitCommonDir);
    await writeFileAtomicSafeAsync(excludePath, nextContent, {
      matchedRealRoot: realGitCommonDir,
      label: '.git/info/exclude',
      tempPrefix: 'openscad-exclude',
    });
  } catch (err) {
    logger.warn('Could not update .git/info/exclude for .openscad_history', {
      component: 'workspaceHistoryGit',
      excludePath,
      error: err,
    });
  }
}

async function ensureHistoryReadmeAsync(
  realWorkspaceRoot: string,
  logger: ServerLogger
): Promise<string | null> {
  const historyDir = join(realWorkspaceRoot, WORKSPACE_HISTORY_DIR_NAME);
  const readmePath = join(historyDir, WORKSPACE_HISTORY_README_NAME);

  try {
    try {
      const existingHistSt = await lstat(historyDir);
      if (existingHistSt.isSymbolicLink() || !existingHistSt.isDirectory()) {
        logger.warn('Refusing to use symlinked or non-directory .openscad_history root', {
          component: 'workspaceHistoryGit',
          historyDir,
        });
        return null;
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT') {
        await mkdir(historyDir, { recursive: true });
        const createdHistSt = await lstat(historyDir);
        if (createdHistSt.isSymbolicLink() || !createdHistSt.isDirectory()) {
          logger.warn('Refusing to use symlinked or non-directory .openscad_history root', {
            component: 'workspaceHistoryGit',
            historyDir,
          });
          return null;
        }
      } else {
        throw err;
      }
    }

    const realHistoryDir = await realpath(historyDir);
    if (realHistoryDir !== join(realWorkspaceRoot, WORKSPACE_HISTORY_DIR_NAME)) {
      logger.warn('Refusing .openscad_history path resolving outside workspace root', {
        component: 'workspaceHistoryGit',
        historyDir,
        realHistoryDir,
      });
      return null;
    }

    let alreadyExists = false;
    try {
      const st = await lstat(readmePath);
      if (st.isSymbolicLink()) {
        logger.warn('Skipping symlinked .openscad_history/README.md', {
          component: 'workspaceHistoryGit',
          readmePath,
        });
        return realHistoryDir;
      }
      alreadyExists = st.isFile();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    if (!alreadyExists) {
      await writeFileAtomicSafeAsync(readmePath, WORKSPACE_HISTORY_README_CONTENT, {
        matchedRealRoot: realWorkspaceRoot,
        label: '.openscad_history/README.md',
        tempPrefix: 'openscad-readme',
      });
    }
    return realHistoryDir;
  } catch (err) {
    logger.warn('Could not initialize .openscad_history/README.md', {
      component: 'workspaceHistoryGit',
      historyDir,
      error: err,
    });
    return null;
  }
}

/**
 * Ensures the workspace containing a `.scad` file has a Git repository (`git init` if missing;
 * reuses existing repo if present), excludes `.openscad_history/` in `.git/info/exclude`,
 * and creates `<workspaceRoot>/.openscad_history/README.md`.
 */
export async function ensureWorkspaceGitRepoAsync(
  workspaceRoot: string,
  logger: ServerLogger = defaultServerLogger
): Promise<EnsureWorkspaceGitRepoResult> {
  let realWs: string;
  try {
    realWs = await realpath(workspaceRoot);
  } catch (err) {
    return {
      ok: false,
      reason: `Workspace directory unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let repoRoot = await resolveCachedGitTopLevelAsync(realWs);
  let createdRepo = false;

  if (!repoRoot) {
    const initRes = await wsHistRunGit(realWs, ['init']);
    if (!initRes.ok) {
      logger.warn('Could not initialize Git repository in OpenSCAD workspace', {
        component: 'workspaceHistoryGit',
        workspaceRoot: realWs,
        error: initRes.message,
      });
      // Still ensure .openscad_history/README.md so local history continues working even without git
      const fallbackHistoryDir = await ensureHistoryReadmeAsync(realWs, logger);
      return {
        ok: false,
        workspaceRoot: realWs,
        historyDir: fallbackHistoryDir ?? undefined,
        reason: initRes.message,
      };
    }
    clearWorkspaceDepsCaches();
    repoRoot = (await resolveCachedGitTopLevelAsync(realWs)) ?? realWs;
    createdRepo = true;
  }

  const gitCommonDir = await resolveGitCommonDirAsync(repoRoot);
  if (gitCommonDir) {
    await ensureGitInfoExcludeAsync(gitCommonDir, logger);
  }

  const historyDir = await ensureHistoryReadmeAsync(realWs, logger);
  if (!historyDir) {
    return {
      ok: false,
      repoRoot,
      workspaceRoot: realWs,
      gitCommonDir: gitCommonDir ?? undefined,
      reason: 'Refusing to use unsafe or unreadable .openscad_history directory',
      createdRepo,
    };
  }
  return {
    ok: true,
    repoRoot,
    workspaceRoot: realWs,
    gitCommonDir: gitCommonDir ?? undefined,
    historyDir,
    createdRepo,
  };
}

async function resolveGitAuthorArgsAsync(repoRoot: string): Promise<string[]> {
  const [nameRes, emailRes] = await Promise.all([
    wsHistRunGit(repoRoot, ['config', '--get', 'user.name']),
    wsHistRunGit(repoRoot, ['config', '--get', 'user.email']),
  ]);
  const args: string[] = [];
  if (!nameRes.ok || !nameRes.stdout.trim()) {
    args.push('-c', 'user.name=OpenSCAD Preview');
  }
  if (!emailRes.ok || !emailRes.stdout.trim()) {
    args.push('-c', 'user.email=openscad-preview@local');
  }
  return args;
}

/**
 * Commits ONLY model-change metadata inside `<workspaceRoot>/.openscad_history/` (`README.md`,
 * `manifest.json`, and `items/*.bundle.json`, plus tracked deletions) on the current Git branch
 * without touching the user's `.scad` working tree or unrelated staged files.
 * Local draft `pins.json` files and derived rendered mesh caches in `cache/` are never tracked
 * (active pins that triggered a modification are stored inside each iteration's `.bundle.json`).
 */
export async function commitWorkspaceHistoryAsync(params: {
  workspaceRoot: string;
  modelKey?: string;
  commitMessage: string;
  logger?: ServerLogger;
}): Promise<CommitWorkspaceHistoryResult> {
  const logger = params.logger ?? defaultServerLogger;
  const ensured = await ensureWorkspaceGitRepoAsync(params.workspaceRoot, logger);
  if (!ensured.ok || !ensured.repoRoot || !ensured.workspaceRoot) {
    return {
      ok: false,
      committed: false,
      reason: ensured.reason ?? 'Workspace Git repository unavailable.',
    };
  }

  const repoRoot = ensured.repoRoot;
  const realWs = ensured.workspaceRoot;
  const createdRepo = Boolean(ensured.createdRepo);

  return enqueuePerRepoCommit(repoRoot, async () => {
    const historyAbs = join(realWs, WORKSPACE_HISTORY_DIR_NAME);
    const historyRel = relative(repoRoot, historyAbs).replace(/\\/g, '/');
    if (!historyRel || historyRel.startsWith('..') || isAbsolute(historyRel)) {
      return {
        ok: false,
        committed: false,
        repoRoot,
        createdRepo,
        reason: 'History directory lies outside the Git repository root.',
      };
    }

    const wsHistFileExists = async (p: string): Promise<boolean> => {
      try {
        const st = await lstat(p);
        return !st.isSymbolicLink() && st.isFile();
      } catch {
        return false;
      }
    };
    const wsHistDirExists = async (p: string): Promise<boolean> => {
      try {
        const st = await lstat(p);
        return !st.isSymbolicLink() && st.isDirectory();
      } catch {
        return false;
      }
    };

    const toStageFiles: string[] = [];
    const readmeAbs = join(historyAbs, WORKSPACE_HISTORY_README_NAME);
    if (await wsHistFileExists(readmeAbs)) {
      toStageFiles.push(`${historyRel}/${WORKSPACE_HISTORY_README_NAME}`);
    }

    const targetModelKeys: string[] = [];
    const hasExplicitModelKey = Boolean(params.modelKey && isValidModelKey(params.modelKey));
    if (hasExplicitModelKey) {
      targetModelKeys.push(params.modelKey!);
    } else {
      try {
        const entries = await readdir(historyAbs, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && isValidModelKey(e.name)) {
            targetModelKeys.push(e.name);
          }
        }
      } catch (err) {
        logger.debug('Skipped enumerating .openscad_history model dirs for commit', {
          component: 'workspaceHistoryGit',
          historyAbs,
          error: err,
        });
      }
    }

    const collectRegularFiles = async (dirAbs: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const nextAbs = join(dirAbs, entry.name);
        const nextRel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await collectRegularFiles(nextAbs, nextRel);
        } else if (entry.isFile()) {
          toStageFiles.push(nextRel);
        }
      }
    };

    for (const mKey of targetModelKeys) {
      const modelAbs = join(historyAbs, mKey);
      const modelRel = `${historyRel}/${mKey}`;
      if (!(await wsHistDirExists(modelAbs))) {
        continue;
      }
      if (await wsHistFileExists(join(modelAbs, 'manifest.json'))) {
        toStageFiles.push(`${modelRel}/manifest.json`);
      }
      const sourceAbs = join(modelAbs, 'source');
      if (await wsHistDirExists(sourceAbs)) {
        try {
          await collectRegularFiles(sourceAbs, `${modelRel}/source`);
        } catch (err) {
          logger.debug('Skipped reading .openscad_history source dir for staging', {
            component: 'workspaceHistoryGit',
            sourceAbs,
            error: err,
          });
        }
      }
      const itemsAbs = join(modelAbs, 'items');
      if (await wsHistDirExists(itemsAbs)) {
        try {
          const itemEntries = await readdir(itemsAbs, { withFileTypes: true });
          for (const item of itemEntries) {
            if (!item.isFile()) continue;
            // Stage only metadata bundles (.bundle.json / legacy .bundle.json.gz), never local per-iter dirs or caches
            if (item.name.endsWith('.bundle.json') || item.name.endsWith('.bundle.json.gz')) {
              toStageFiles.push(`${modelRel}/items/${item.name}`);
            }
          }
        } catch (err) {
          logger.debug('Skipped reading .openscad_history items dir for staging', {
            component: 'workspaceHistoryGit',
            itemsAbs,
            error: err,
          });
        }
      }
    }

    const headCheck = await wsHistRunGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    const hasHead = headCheck.ok;
    const headSha = hasHead ? headCheck.stdout.trim() : undefined;
    let headTree: string | undefined;
    if (hasHead && headSha) {
      const treeRes = await wsHistRunGit(repoRoot, ['rev-parse', '--verify', `${headSha}^{tree}`]);
      if (!treeRes.ok) {
        return { ok: false, committed: false, repoRoot, createdRepo, reason: treeRes.message };
      }
      headTree = treeRes.stdout.trim();
    }

    if (!hasHead && toStageFiles.length === 0) {
      return { ok: true, committed: false, repoRoot, createdRepo };
    }

    // Build the commit tree in an isolated temporary GIT_INDEX_FILE seeded from HEAD^{tree}.
    // This guarantees:
    //  1) User staged files in .git/index and unstaged working-tree edits are never touched.
    //  2) Legacy tracked pins.json and deleted/evicted items are cleanly removed from Git tracking
    //     without deleting local working-tree draft files.
    const tempIndexPath = join(
      tmpdir(),
      `openscad-git-index-${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`
    );
    const tempEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };

    try {
      if (hasHead && headTree) {
        const readRes = await wsHistRunGit(
          repoRoot,
          ['read-tree', headTree],
          WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
          tempEnv
        );
        if (!readRes.ok) {
          return { ok: false, committed: false, repoRoot, createdRepo, reason: readRes.message };
        }

        // Clear target scope from temp index so deletions, evictions, and legacy pins.json are untracked
        const clearScope = hasExplicitModelKey
          ? `${historyRel}/${params.modelKey!}`
          : historyRel;
        const clearRes = await wsHistRunGit(
          repoRoot,
          ['rm', '-q', '-r', '--cached', '-f', '--ignore-unmatch', '--', clearScope],
          WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
          tempEnv
        );
        if (!clearRes.ok) {
          logger.debug('Clearing temp index scope under .openscad_history skipped', {
            component: 'workspaceHistoryGit',
            clearScope,
            error: clearRes.message,
          });
        }
      }

      if (toStageFiles.length > 0) {
        const addRes = await wsHistRunGit(
          repoRoot,
          ['add', '-f', '--', ...toStageFiles],
          WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
          tempEnv
        );
        if (!addRes.ok) {
          logger.warn('Failed to stage .openscad_history metadata files', {
            component: 'workspaceHistoryGit',
            repoRoot,
            error: addRes.message,
          });
          return { ok: false, committed: false, repoRoot, createdRepo, reason: addRes.message };
        }
      }

      const writeTreeRes = await wsHistRunGit(
        repoRoot,
        ['write-tree'],
        WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
        tempEnv
      );
      if (!writeTreeRes.ok) {
        return { ok: false, committed: false, repoRoot, createdRepo, reason: writeTreeRes.message };
      }
      const newTree = writeTreeRes.stdout.trim();
      if (hasHead && newTree === headTree) {
        return { ok: true, committed: false, commitSha: headSha, repoRoot, createdRepo };
      }

      const authorArgs = await resolveGitAuthorArgsAsync(repoRoot);
      const safeMsg = (params.commitMessage || 'openscad: update design history').slice(0, 240);
      const commitTreeArgs = [
        ...authorArgs,
        'commit-tree',
        newTree,
        ...(hasHead && headSha ? ['-p', headSha] : []),
        '-m',
        safeMsg,
      ];
      const commitTreeRes = await wsHistRunGit(
        repoRoot,
        commitTreeArgs,
        WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
        tempEnv
      );
      if (!commitTreeRes.ok) {
        logger.warn('Failed to create .openscad_history commit object', {
          component: 'workspaceHistoryGit',
          repoRoot,
          error: commitTreeRes.message,
        });
        return { ok: false, committed: false, repoRoot, createdRepo, reason: commitTreeRes.message };
      }
      const newCommitSha = commitTreeRes.stdout.trim();

      const symRefRes = await wsHistRunGit(repoRoot, ['symbolic-ref', '-q', 'HEAD']);
      const symRef = symRefRes.ok ? symRefRes.stdout.trim() : '';
      const updateRefArgs = symRef
        ? [
            'update-ref',
            '-m',
            safeMsg,
            symRef,
            newCommitSha,
            hasHead && headSha ? headSha : '0'.repeat(40),
          ]
        : [
            'update-ref',
            '--no-deref',
            '-m',
            safeMsg,
            'HEAD',
            newCommitSha,
            ...(hasHead && headSha ? [headSha] : []),
          ];
      const updateRefRes = await wsHistRunGit(repoRoot, updateRefArgs);
      if (!updateRefRes.ok) {
        logger.warn('Failed to advance current branch ref for .openscad_history commit', {
          component: 'workspaceHistoryGit',
          repoRoot,
          error: updateRefRes.message,
        });
        return { ok: false, committed: false, repoRoot, createdRepo, reason: updateRefRes.message };
      }

      // Synchronize ONLY .openscad_history entries in the real .git/index with the new HEAD
      // (leaves user staged files and unstaged working-tree edits completely untouched).
      const syncRes = await wsHistRunGit(repoRoot, ['reset', '-q', 'HEAD', '--', historyRel]);
      if (!syncRes.ok) {
        logger.debug('Post-commit index sync for .openscad_history returned non-zero', {
          component: 'workspaceHistoryGit',
          historyRel,
          error: syncRes.message,
        });
      }

      return {
        ok: true,
        committed: true,
        commitSha: newCommitSha,
        repoRoot,
        createdRepo,
      };
    } finally {
      await unlink(tempIndexPath).catch(() => undefined);
    }
  });
}

/**
 * Lazily recovers externalized `.scad` and dependency files for a historical iteration from
 * Git history (e.g., after a fresh `git clone` where untracked `items/<iterId>/` folders are
 * not yet present locally) by locating the commit that introduced `items/<iterId>.bundle.json`
 * and reading `.openscad_history/<modelKey>/source/<relPath>` at that commit.
 */
export async function hydrateExternalIterationFilesFromGitAsync(params: {
  workspaceRoot: string;
  modelKey: string;
  iterationId: string;
  missingFiles: readonly ExternalIterationFileRef[];
  logger?: ServerLogger;
}): Promise<WorkspaceFilePayload[]> {
  if (params.missingFiles.length === 0 || !isValidModelKey(params.modelKey)) {
    return [];
  }
  const logger = params.logger ?? defaultServerLogger;
  let realWs: string;
  try {
    realWs = await realpath(resolve(params.workspaceRoot));
  } catch {
    return [];
  }
  const repoRoot = await resolveCachedGitTopLevelAsync(realWs);
  if (!repoRoot) {
    return [];
  }
  const historyAbs = join(realWs, WORKSPACE_HISTORY_DIR_NAME);
  const historyRel = relative(repoRoot, historyAbs).replace(/\\/g, '/');
  if (!historyRel || historyRel.startsWith('..') || isAbsolute(historyRel)) {
    return [];
  }

  const bundleRel = `${historyRel}/${params.modelKey}/items/${params.iterationId}.bundle.json`;
  const logRes = await wsHistRunGit(repoRoot, [
    'log',
    '-n',
    '1',
    '--diff-filter=A',
    '--format=%H',
    '--',
    bundleRel,
  ]);
  const commitSha = logRes.ok ? logRes.stdout.trim() : '';
  if (!commitSha || !/^[0-9a-f]{40}$/i.test(commitSha)) {
    return [];
  }

  const recovered: WorkspaceFilePayload[] = [];
  for (const ref of params.missingFiles) {
    const gitObjPath = `${commitSha}:${historyRel}/${params.modelKey}/source/${ref.path}`;
    try {
      const { stdout } = await wsHistExecFileAsync('git', ['show', gitObjPath], {
        cwd: repoRoot,
        encoding: 'buffer',
        timeout: WORKSPACE_HISTORY_GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      recovered.push({
        path: ref.path,
        content: ref.encoding === 'base64' ? buf.toString('base64') : buf.toString('utf8'),
        encoding: ref.encoding,
      });
    } catch (err) {
      logger.debug('Could not hydrate external iteration file from Git commit', {
        component: 'workspaceHistoryGit',
        gitObjPath,
        error: err,
      });
    }
  }
  return recovered;
}

/**
 * Lightweight persistent index mapping `modelKey -> { workspaceRoot, filePath }` inside
 * `${PLUGIN_DATA}/iterations/workspace-index.json` so server restarts can immediately locate
 * `<workspaceRoot>/.openscad_history/` even when an RPC caller supplies only `modelKey`.
 */
export class WorkspaceHistoryIndex {
  private readonly indexPath: string;
  private readonly rootDir: string;
  private entries = new Map<string, WorkspaceHistoryIndexEntry>();
  private loaded = false;

  constructor(baseDataDir: string) {
    this.rootDir = resolve(baseDataDir);
    this.indexPath = join(this.rootDir, 'workspace-index.json');
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.indexPath)) return;
    try {
      const raw = readFileSync(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as { entries?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        return;
      }
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (!isValidModelKey(k) || !v || typeof v !== 'object') continue;
        const obj = v as Record<string, unknown>;
        if (typeof obj.workspaceRoot !== 'string' || !obj.workspaceRoot.trim()) continue;
        this.entries.set(k, {
          workspaceRoot: obj.workspaceRoot,
          ...(typeof obj.filePath === 'string' && obj.filePath.trim() ? { filePath: obj.filePath } : {}),
          updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
        });
      }
    } catch (err) {
      defaultServerLogger.debug('Ignoring corrupt workspace-index.json', {
        component: 'workspaceHistoryGit',
        indexPath: this.indexPath,
        error: err,
      });
    }
  }

  private flush(): void {
    const obj: Record<string, WorkspaceHistoryIndexEntry> = {};
    for (const [k, v] of this.entries.entries()) {
      obj[k] = v;
    }
    try {
      const dir = dirname(this.indexPath);
      mkdirSync(dir, { recursive: true });
      const realDir = realpathSync(dir);
      writeFileAtomicSafe(
        this.indexPath,
        JSON.stringify({ schemaVersion: 1, entries: obj }, null, 2) + '\n',
        {
          matchedRealRoot: realDir,
          label: 'workspace-index.json',
          tempPrefix: 'openscad-ws-index',
        }
      );
    } catch (err) {
      defaultServerLogger.debug('Could not persist workspace-index.json', {
        component: 'workspaceHistoryGit',
        indexPath: this.indexPath,
        error: err,
      });
    }
  }

  register(modelKey: string, workspaceRoot: string, filePath?: string): void {
    if (!isValidModelKey(modelKey) || !workspaceRoot.trim()) return;
    this.ensureLoaded();
    const prev = this.entries.get(modelKey);
    if (prev && prev.workspaceRoot === workspaceRoot && prev.filePath === filePath) {
      return;
    }
    this.entries.delete(modelKey);
    this.entries.set(modelKey, {
      workspaceRoot,
      ...(filePath ? { filePath } : {}),
      updatedAt: Date.now(),
    });
    while (this.entries.size > WORKSPACE_HISTORY_INDEX_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.flush();
  }

  lookup(modelKey: string): WorkspaceHistoryIndexEntry | undefined {
    if (!isValidModelKey(modelKey)) return undefined;
    this.ensureLoaded();
    return this.entries.get(modelKey);
  }

  listWorkspaceRoots(): string[] {
    this.ensureLoaded();
    const roots = new Set<string>();
    for (const entry of this.entries.values()) {
      roots.add(entry.workspaceRoot);
    }
    return [...roots];
  }
}
