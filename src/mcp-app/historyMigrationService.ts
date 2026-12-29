// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  IterationStore,
  computeModelKey,
  isValidModelKey,
  resolveIterationStoreDir,
  type HistoryStoreConversionResult,
  type IterMigGitHydrateFn,
  type MigratedIterationSnapshot,
} from './iterationStore.ts';
import { iterStoreIsMarkerClearedFor } from './iterationStoreSanitizers.ts';
import { defaultServerLogger, type ServerLogger } from './logger.ts';
import { isWithinRealRoot } from './pathSecurity.ts';
import {
  WORKSPACE_HISTORY_DIR_NAME,
  WorkspaceHistoryIndex,
  commitWorkspaceHistorySeriesAsync,
  ensureWorkspaceGitRepoAsync,
  hydrateExternalIterationFilesFromGitAsync,
  type CommitWorkspaceHistoryResult,
} from './workspaceHistoryGit.ts';

export interface ModelHistoryConversionReport {
  changed: boolean;
  adoptedSubdirHistory: boolean;
  rekeyedFromModelKey?: string;
  mergedLegacyStores: number;
  upgradedBundles: number;
  movedMeshes: number;
  mergedIterations: number;
  migratedParamCount: number;
  missingParamCount: number;
  committed: boolean;
  commitSha?: string;
}

export interface BatchModelConversionEntry {
  modelKey: string;
  displayName: string;
  filePath?: string;
  operations: string[];
  changed: boolean;
  committed: boolean;
  error?: string;
}

export interface WorkspaceHistoryBatchReport {
  dryRun: boolean;
  workspaceRoot: string;
  legacyRootsScanned: string[];
  modelsInspected: number;
  modelsConverted: number;
  modelsSkipped: number;
  entries: BatchModelConversionEntry[];
}

const HIST_MIG_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.openscad_history',
  'dist',
  'build',
  '.cache',
]);

async function histMigPathExistsAsync(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function histMigValidateWorkspaceScadPathAsync(
  realWs: string,
  candidatePath: string | undefined
): Promise<string | undefined> {
  if (!candidatePath?.trim()) return undefined;
  try {
    const realPath = await realpath(candidatePath);
    if (!isWithinRealRoot(realWs, realPath)) return undefined;
    if (!realPath.toLowerCase().endsWith('.scad')) return undefined;
    const st = await lstat(realPath);
    if (!st.isFile()) return undefined;
    return realPath;
  } catch {
    return undefined;
  }
}

/**
 * Read-only probe for a pre-PLUGIN_DATA OS-cache iterations directory.
 * Never creates directories or alters permissions; verifies non-symlink directory owned by
 * the current user on POSIX. Gated off when `OPENSCAD_ITERATIONS_DIR` is explicitly set or
 * when an isolated test store is injected (unless `includeOsCache: true` is explicitly passed).
 */
export async function probeLegacyCacheRootAsync(options: {
  defaultStoreRoot: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  includeOsCache?: boolean;
  isIsolatedStore?: boolean;
}): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!options.includeOsCache) {
    if (options.isIsolatedStore || env.OPENSCAD_ITERATIONS_DIR?.trim()) {
      return null;
    }
  }

  const osCacheEnv: NodeJS.ProcessEnv = { ...env };
  delete osCacheEnv.OPENSCAD_ITERATIONS_DIR;
  delete osCacheEnv.PLUGIN_DATA;
  delete osCacheEnv.OPENSCAD_PLUGIN_DATA;
  const candidate = resolveIterationStoreDir(osCacheEnv, platform);
  if (!candidate) return null;

  try {
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return null;
    }
    const realCandidate = await realpath(candidate);
    let realDefault = resolve(options.defaultStoreRoot);
    try {
      realDefault = await realpath(options.defaultStoreRoot);
    } catch {
      // defaultStoreRoot may not exist yet
    }
    if (realCandidate === realDefault) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

async function histMigFindSubdirHistoryDirsForEntryAsync(
  realWorkspaceRoot: string,
  absEntry: string
): Promise<string[]> {
  const found: string[] = [];
  let realEntry: string;
  try {
    realEntry = await realpath(absEntry);
  } catch {
    realEntry = resolve(absEntry);
  }
  if (!isWithinRealRoot(realWorkspaceRoot, realEntry)) {
    return found;
  }
  let cursor = dirname(realEntry);
  let depth = 0;
  while (depth < 16 && cursor !== realWorkspaceRoot && isWithinRealRoot(realWorkspaceRoot, cursor)) {
    const histPath = join(cursor, WORKSPACE_HISTORY_DIR_NAME);
    try {
      const st = await lstat(histPath);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const realHist = await realpath(histPath);
        if (isWithinRealRoot(realWorkspaceRoot, realHist)) {
          found.push(realHist);
        }
      }
    } catch {
      // Not present in this parent dir
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    depth++;
  }
  return found;
}

function histMigMergeSnapshots(
  target: Map<string, MigratedIterationSnapshot>,
  incoming: readonly MigratedIterationSnapshot[]
): void {
  for (const snap of incoming) {
    if (!target.has(snap.id) || (snap.files.length > 0 && target.get(snap.id)!.files.length === 0)) {
      target.set(snap.id, snap);
    }
  }
}

async function histMigShouldSkipMergedLegacyStoreAsync(
  wsStore: IterationStore,
  legacyStore: IterationStore,
  sourceModelKey: string,
  targetModelKey: string,
  realWorkspaceRoot: string
): Promise<{ skip: boolean; cleared: boolean }> {
  const legacyManifest = await legacyStore.getManifestMetaAsync(sourceModelKey);
  if (!legacyManifest) {
    return { skip: true, cleared: false };
  }
  const marker = await legacyStore.readMigrationMarkerAsync(sourceModelKey);
  if (iterStoreIsMarkerClearedFor(marker, legacyManifest.updatedAt, realWorkspaceRoot)) {
    return { skip: true, cleared: true };
  }
  if (
    marker &&
    marker.migratedToWorkspaceRoot === realWorkspaceRoot &&
    marker.migratedToModelKey === targetModelKey
  ) {
    const wsManifest = await wsStore.getManifestMetaAsync(targetModelKey);
    if (wsManifest) {
      const wsIds = new Set(wsManifest.iterations.map((it) => it.id));
      const allPresent = legacyManifest.iterations.every((it) => wsIds.has(it.id));
      if (allPresent || marker.migratedAt >= legacyManifest.updatedAt) {
        return { skip: true, cleared: false };
      }
    }
  }
  return { skip: false, cleared: false };
}

/**
 * Idempotently converts, merges, upgrades, and chronologically commits all historical data
 * for a single workspace model into `<workspaceRoot>/.openscad_history/<modelKey>/`.
 * Call ONLY on authorized writes (`preview_openscad`, authorized `migrate_history_metadata`,
 * or explicit CLI conversion) — never on read-only lookups.
 */
export async function ensureModelHistoryConvertedAsync(params: {
  wsStore: IterationStore;
  defaultStore: IterationStore;
  workspaceRoot: string;
  modelKey: string;
  absEntry?: string;
  extraLegacyStores?: readonly IterationStore[];
  backfillMissingParameters?: boolean;
  logger?: ServerLogger;
  commitSeriesAsync?: (
    snapshots: readonly MigratedIterationSnapshot[],
    prefix: string
  ) => Promise<CommitWorkspaceHistoryResult | null>;
  hydrateFromGitAsync?: IterMigGitHydrateFn;
}): Promise<ModelHistoryConversionReport> {
  const logger = params.logger ?? defaultServerLogger;
  const report: ModelHistoryConversionReport = {
    changed: false,
    adoptedSubdirHistory: false,
    mergedLegacyStores: 0,
    upgradedBundles: 0,
    movedMeshes: 0,
    mergedIterations: 0,
    migratedParamCount: 0,
    missingParamCount: 0,
    committed: false,
  };

  if (!isValidModelKey(params.modelKey)) {
    return report;
  }

  let realWs: string;
  try {
    realWs = await realpath(params.workspaceRoot);
  } catch {
    return report;
  }

  const targetIdentity = params.absEntry
    ? computeModelKey({ filePath: params.absEntry })
    : undefined;
  const snapshotsById = new Map<string, MigratedIterationSnapshot>();

  const accumulate = (res: HistoryStoreConversionResult): void => {
    if (res.changed) report.changed = true;
    report.upgradedBundles += res.upgradedBundles;
    report.movedMeshes += res.movedMeshes;
    report.mergedIterations += res.mergedIterations;
    report.migratedParamCount += res.migratedParamCount;
    report.missingParamCount += res.missingParamCount;
    if (res.rekeyedFromModelKey && !report.rekeyedFromModelKey) {
      report.rekeyedFromModelKey = res.rekeyedFromModelKey;
    }
    histMigMergeSnapshots(snapshotsById, res.snapshotsForGit);
  };

  // 1. Adopt any pre-existing subdirectory `.openscad_history` (e.g., user ran `git init` in parent)
  if (params.absEntry) {
    const subdirHistDirs = await histMigFindSubdirHistoryDirsForEntryAsync(realWs, params.absEntry);
    for (const subHistDir of subdirHistDirs) {
      try {
        const subStore = new IterationStore({
          rootDir: subHistDir,
          compressBundles: false,
          meshSubdir: 'cache',
          externalizeFiles: true,
        });
        let sourceKey: string | undefined;
        if (await subStore.getModelInfoAsync(params.modelKey)) {
          sourceKey = params.modelKey;
        } else if (targetIdentity) {
          const relocated = await subStore.findRelocatedModelCandidatesAsync(targetIdentity, realWs);
          if (relocated.length > 0) {
            sourceKey = relocated[0].oldModelKey;
          }
        }
        if (sourceKey) {
          const check = await histMigShouldSkipMergedLegacyStoreAsync(
            params.wsStore,
            subStore,
            sourceKey,
            params.modelKey,
            realWs
          );
          if (!check.skip) {
            const merged = await params.wsStore.mergeModelFromStoreAsync(subStore, {
              sourceModelKey: sourceKey,
              targetModelKey: params.modelKey,
              targetIdentity,
              workspaceRoot: realWs,
              allowMergeIntoExisting: true,
            });
            accumulate(merged);
            if (merged.changed) {
              report.adoptedSubdirHistory = true;
            }
          }
        }
      } catch (err) {
        logger.debug('Skipped unreadable subdirectory .openscad_history during adoption', {
          component: 'historyMigrationService',
          subHistDir,
          error: err,
        });
      }
    }
  }

  // 2. Rekey relocated / renamed / case-variant / cloned model dir inside wsStore
  if (targetIdentity && (await params.wsStore.getModelInfoAsync(params.modelKey)) === null) {
    try {
      const candidates = await params.wsStore.findRelocatedModelCandidatesAsync(
        targetIdentity,
        realWs
      );
      if (candidates.length > 0) {
        const top = candidates[0];
        const isHighConfidence =
          top.reason === 'same_inode' ||
          top.reason === 'workspace_rel_path' ||
          top.reason === 'case_path' ||
          candidates.length === 1;
        if (isHighConfidence && top.oldModelKey !== params.modelKey) {
          const rekeyed = await params.wsStore.rekeyModelDirectoryAsync(
            top.oldModelKey,
            targetIdentity,
            realWs
          );
          accumulate(rekeyed);
        }
      }
    } catch (err) {
      logger.debug('Skipped relocated model rekeying in workspace history store', {
        component: 'historyMigrationService',
        workspaceRoot: realWs,
        modelKey: params.modelKey,
        error: err,
      });
    }
  }

  // 3. Merge split or legacy history from defaultStore + optional extra legacy / OS-cache stores
  const legacyStores: IterationStore[] = [params.defaultStore, ...(params.extraLegacyStores ?? [])];
  const seenStoreRoots = new Set<string>([params.wsStore.rootDir]);
  for (const legacyStore of legacyStores) {
    if (seenStoreRoots.has(legacyStore.rootDir)) continue;
    seenStoreRoots.add(legacyStore.rootDir);

    let sourceKey: string | undefined;
    if (await legacyStore.getModelInfoAsync(params.modelKey)) {
      sourceKey = params.modelKey;
    } else if (targetIdentity && (await params.wsStore.getModelInfoAsync(params.modelKey)) === null) {
      try {
        const candidates = await legacyStore.findRelocatedModelCandidatesAsync(
          targetIdentity,
          realWs
        );
        if (candidates.length > 0) {
          const top = candidates[0];
          // Shared global stores can contain unrelated workspaces with identical workspaceRelPath
          // (e.g., main.scad). Restrict relocation matching on shared stores to same_inode or case_path.
          if (top.reason === 'same_inode' || top.reason === 'case_path') {
            sourceKey = top.oldModelKey;
          }
        }
      } catch {
        // Ignore unreadable legacy store
      }
    }

    if (!sourceKey) continue;
    try {
      const check = await histMigShouldSkipMergedLegacyStoreAsync(
        params.wsStore,
        legacyStore,
        sourceKey,
        params.modelKey,
        realWs
      );
      if (check.skip) continue;

      const merged = await params.wsStore.mergeModelFromStoreAsync(legacyStore, {
        sourceModelKey: sourceKey,
        targetModelKey: params.modelKey,
        targetIdentity,
        workspaceRoot: realWs,
        allowMergeIntoExisting: true,
      });
      accumulate(merged);
      if (merged.changed) {
        report.mergedLegacyStores++;
      }
    } catch (err) {
      logger.debug('Skipped legacy store merge error during history conversion', {
        component: 'historyMigrationService',
        legacyRoot: legacyStore.rootDir,
        modelKey: params.modelKey,
        error: err,
      });
    }
  }

  // 4. In-place upgrade of early PR #97 `.openscad_history` layouts (v1 inline bundles, items/*.off.gz, missing parameterState)
  if ((await params.wsStore.getModelInfoAsync(params.modelKey)) !== null) {
    try {
      const upgraded = await params.wsStore.upgradeModelInPlaceAsync(params.modelKey, {
        workspaceRoot: realWs,
        filePath: params.absEntry,
        hydrateFromGitAsync: params.hydrateFromGitAsync,
        backfillMissingParameters: params.backfillMissingParameters ?? true,
      });
      accumulate(upgraded);
    } catch (err) {
      logger.debug('In-place upgrade of workspace history model encountered an error', {
        component: 'historyMigrationService',
        workspaceRoot: realWs,
        modelKey: params.modelKey,
        error: err,
      });
    }
  }

  // 5. Commit converted/migrated history chronologically (1 commit per iteration snapshot)
  if (report.changed && params.commitSeriesAsync) {
    const manifest = await params.wsStore.getManifestMetaAsync(params.modelKey);
    const orderedSnapshots: MigratedIterationSnapshot[] = [];
    if (manifest) {
      for (const meta of manifest.iterations) {
        const snap = snapshotsById.get(meta.id);
        if (snap) orderedSnapshots.push(snap);
      }
      for (const [id, snap] of snapshotsById.entries()) {
        if (!orderedSnapshots.some((s) => s.id === id)) {
          orderedSnapshots.push(snap);
        }
      }
    } else {
      orderedSnapshots.push(...snapshotsById.values());
    }
    const commitRes = await params.commitSeriesAsync(
      orderedSnapshots,
      'openscad: convert design history'
    );
    if (commitRes?.ok && commitRes.committed) {
      report.committed = true;
      report.commitSha = commitRes.commitSha;
    }
  }

  return report;
}

async function histMigCollectScadFilesAsync(
  realRoot: string,
  maxFiles = 500
): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (HIST_MIG_IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.scad')) {
        results.push(join(dir, entry.name));
      }
    }
  };
  await walk(realRoot, 0);
  return results;
}

/**
 * Batch-converts (or inspects with `dryRun: true`, performing ZERO disk writes or `git init`)
 * all historical OpenSCAD design histories associated with a workspace directory.
 */
export async function convertWorkspaceHistoryBatchAsync(params: {
  workspaceRoot: string;
  legacyDirs?: readonly string[];
  includeOsCache?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  logger?: ServerLogger;
}): Promise<WorkspaceHistoryBatchReport> {
  const logger = params.logger ?? defaultServerLogger;
  const dryRun = Boolean(params.dryRun);
  const realWs = await realpath(resolve(params.workspaceRoot));
  const env = params.env ?? process.env;

  // Build list of existing read-only legacy roots (never mkdir on dryRun or missing roots)
  const legacyRootPaths: string[] = [];
  const addExistingDir = async (rawPath: string | undefined): Promise<void> => {
    if (!rawPath?.trim()) return;
    try {
      const st = await lstat(rawPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      const real = await realpath(rawPath);
      if (!legacyRootPaths.includes(real)) legacyRootPaths.push(real);
    } catch {
      // Ignore missing dir
    }
  };

  for (const dir of params.legacyDirs ?? []) {
    await addExistingDir(dir);
  }
  const defaultRootCandidate = resolveIterationStoreDir(env);
  await addExistingDir(defaultRootCandidate);

  const osCacheRoot = await probeLegacyCacheRootAsync({
    defaultStoreRoot: defaultRootCandidate,
    env,
    includeOsCache: Boolean(params.includeOsCache),
    isIsolatedStore: false,
  });
  if (osCacheRoot) {
    await addExistingDir(osCacheRoot);
  }

  const legacyStores = legacyRootPaths.map(
    (rootDir) => new IterationStore({ rootDir })
  );

  // Discover all models relevant to this workspace:
  // (a) existing `.scad` files in workspace, (b) existing model dirs in `.openscad_history`,
  // (c) legacy store models whose `filePath` is inside `realWs`.
  const targetMap = new Map<string, { absEntry?: string; displayName: string }>();
  const scadFiles = await histMigCollectScadFilesAsync(realWs);
  for (const scadPath of scadFiles) {
    const id = computeModelKey({ filePath: scadPath });
    targetMap.set(id.modelKey, { absEntry: scadPath, displayName: id.displayName });
  }

  const wsHistDir = join(realWs, WORKSPACE_HISTORY_DIR_NAME);
  let wsHistExists = false;
  try {
    const st = await lstat(wsHistDir);
    wsHistExists = !st.isSymbolicLink() && st.isDirectory();
  } catch {
    wsHistExists = false;
  }

  const existingWsStore = wsHistExists
    ? new IterationStore({
        rootDir: wsHistDir,
        compressBundles: false,
        meshSubdir: 'cache',
        externalizeFiles: true,
      })
    : null;

  if (existingWsStore) {
    try {
      const entries = await readdir(wsHistDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isSymbolicLink() || !e.isDirectory() || !isValidModelKey(e.name)) continue;
        const manifest = await existingWsStore.getManifestMetaAsync(e.name);
        if (!manifest || manifest.isInline) continue;
        if (!targetMap.has(e.name)) {
          const validPath = await histMigValidateWorkspaceScadPathAsync(realWs, manifest.filePath);
          targetMap.set(e.name, { absEntry: validPath, displayName: manifest.displayName });
        }
      }
    } catch {
      // Ignore unreadable wsHistDir
    }
  }

  for (const legacyStore of legacyStores) {
    const paths = await legacyStore.listModelFilePathsAsync();
    for (const rawPath of paths) {
      let matchesWs = false;
      let resolvedPath = rawPath;
      let existingAbsEntry: string | undefined;
      try {
        const realPath = await realpath(rawPath);
        if (isWithinRealRoot(realWs, realPath)) {
          matchesWs = true;
          resolvedPath = realPath;
          existingAbsEntry = await histMigValidateWorkspaceScadPathAsync(realWs, realPath);
        }
      } catch {
        const rel = relative(realWs, resolve(rawPath));
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          matchesWs = true;
        }
      }
      if (!matchesWs) continue;
      const id = computeModelKey({ filePath: resolvedPath });
      if (!targetMap.has(id.modelKey)) {
        targetMap.set(id.modelKey, {
          absEntry: existingAbsEntry,
          displayName: id.displayName,
        });
      }
    }
  }

  const report: WorkspaceHistoryBatchReport = {
    dryRun,
    workspaceRoot: realWs,
    legacyRootsScanned: legacyRootPaths,
    modelsInspected: 0,
    modelsConverted: 0,
    modelsSkipped: 0,
    entries: [],
  };

  if (dryRun) {
    for (const [modelKey, info] of targetMap.entries()) {
      const operations: string[] = [];
      const identity = info.absEntry ? computeModelKey({ filePath: info.absEntry }) : undefined;

      if (info.absEntry) {
        const subDirs = await histMigFindSubdirHistoryDirsForEntryAsync(realWs, info.absEntry);
        if (subDirs.length > 0) {
          operations.push(`adopt_subdir_history(${subDirs.length})`);
        }
      }

      const wsManifest = existingWsStore ? await existingWsStore.getManifestMetaAsync(modelKey) : null;
      if (existingWsStore && !wsManifest && identity) {
        const relocated = await existingWsStore.findRelocatedModelCandidatesAsync(identity, realWs);
        if (relocated.length > 0) {
          operations.push(`rekey_from:${relocated[0].oldModelKey.slice(0, 12)}(${relocated[0].reason})`);
        }
      }

      for (const ls of legacyStores) {
        const lManifest = await ls.getManifestMetaAsync(modelKey);
        if (lManifest) {
          const marker = await ls.readMigrationMarkerAsync(modelKey);
          if (!iterStoreIsMarkerClearedFor(marker, lManifest.updatedAt, realWs)) {
            operations.push(`merge_legacy:${ls.rootDir}`);
          }
        } else if (!wsManifest && identity) {
          const relocated = await ls.findRelocatedModelCandidatesAsync(identity, realWs);
          const top = relocated[0];
          if (top && (top.reason === 'same_inode' || top.reason === 'case_path')) {
            operations.push(`merge_legacy_relocated:${ls.rootDir}(${top.reason})`);
          }
        }
      }

      if (wsManifest) {
        const hasMissingMeta = wsManifest.iterations.some(
          (it) => it.parameterState === undefined && it.parameterMetadataMissing !== true
        );
        const hasGzBundle = wsManifest.iterations.some((it) => it.bundleFileName.endsWith('.gz'));
        const modelDir = join(wsHistDir, modelKey);
        const hasSourceDir = await histMigPathExistsAsync(join(modelDir, 'source'));
        let hasLegacyItemMesh = false;
        let hasUnexternalizedBundle = false;
        try {
          const itemFiles = await readdir(join(modelDir, 'items'));
          hasLegacyItemMesh = itemFiles.some((n) => n.endsWith('.off.gz') || n.endsWith('.svg.gz'));
          const itemDirSet = new Set(itemFiles);
          hasUnexternalizedBundle = wsManifest.iterations.some(
            (it) => it.status === 'ok' && !itemDirSet.has(it.id)
          );
        } catch {
          // Ignore unreadable items dir
        }
        if (hasMissingMeta) operations.push('backfill_parameter_state');
        if (hasGzBundle || (wsManifest.iterations.some((it) => it.status === 'ok') && !hasSourceDir)) {
          operations.push('upgrade_v1_bundles');
        } else if (hasUnexternalizedBundle) {
          operations.push('hydrate_missing_snapshots');
        }
        if (hasLegacyItemMesh) operations.push('move_meshes_to_cache');
        if (!wsManifest.workspaceRelPath && info.absEntry) operations.push('set_workspace_rel_path');
      }

      if (operations.length === 0 && !wsManifest) {
        continue;
      }
      report.modelsInspected++;
      if (operations.length > 0) {
        report.modelsConverted++;
      } else {
        report.modelsSkipped++;
      }
      report.entries.push({
        modelKey,
        displayName: info.displayName,
        ...(info.absEntry ? { filePath: info.absEntry } : {}),
        operations,
        changed: operations.length > 0,
        committed: false,
      });
    }
    return report;
  }

  // Live conversion: only initialize workspace git repo if at least one model has history to convert
  let ensuredGit = false;
  let gitReady = false;
  let wsStore: IterationStore | null = existingWsStore;
  const primaryDefaultStore =
    legacyStores[0] ?? new IterationStore({ rootDir: defaultRootCandidate });
  const extraLegacyStores = legacyStores.slice(1);
  const wsIndex = new WorkspaceHistoryIndex(defaultRootCandidate);

  for (const [modelKey, info] of targetMap.entries()) {
    // Check quickly if there is ANY history anywhere for this model before touching disk
    let hasAnyHistory = Boolean(wsStore && (await wsStore.getModelInfoAsync(modelKey)));
    if (!hasAnyHistory && wsStore && info.absEntry) {
      const relocated = await wsStore.findRelocatedModelCandidatesAsync(
        computeModelKey({ filePath: info.absEntry }),
        realWs
      );
      if (relocated.length > 0) hasAnyHistory = true;
    }
    if (!hasAnyHistory && info.absEntry) {
      const subDirs = await histMigFindSubdirHistoryDirsForEntryAsync(realWs, info.absEntry);
      if (subDirs.length > 0) hasAnyHistory = true;
    }
    if (!hasAnyHistory) {
      for (const ls of legacyStores) {
        const lManifest = await ls.getManifestMetaAsync(modelKey);
        if (lManifest) {
          const marker = await ls.readMigrationMarkerAsync(modelKey);
          if (!iterStoreIsMarkerClearedFor(marker, lManifest.updatedAt, realWs)) {
            hasAnyHistory = true;
            break;
          }
        }
        if (info.absEntry) {
          const relocated = await ls.findRelocatedModelCandidatesAsync(
            computeModelKey({ filePath: info.absEntry }),
            realWs
          );
          const top = relocated[0];
          if (top && (top.reason === 'same_inode' || top.reason === 'case_path')) {
            hasAnyHistory = true;
            break;
          }
        }
      }
    }
    if (!hasAnyHistory) continue;

    report.modelsInspected++;
    if (!ensuredGit) {
      const gitRes = await ensureWorkspaceGitRepoAsync(realWs, logger);
      gitReady = gitRes.ok;
      ensuredGit = true;
    }
    if (!wsStore) {
      wsStore = new IterationStore({
        rootDir: wsHistDir,
        compressBundles: false,
        meshSubdir: 'cache',
        externalizeFiles: true,
      });
    }

    try {
      const conv = await ensureModelHistoryConvertedAsync({
        wsStore,
        defaultStore: primaryDefaultStore,
        extraLegacyStores,
        workspaceRoot: realWs,
        modelKey,
        absEntry: info.absEntry,
        logger,
        commitSeriesAsync: gitReady
          ? (snapshots, prefix) =>
              commitWorkspaceHistorySeriesAsync({
                workspaceRoot: realWs,
                modelKey,
                snapshots,
                commitMessagePrefix: prefix,
                logger,
              })
          : undefined,
        hydrateFromGitAsync: async (mKey, iterId, missingFiles) => {
          const manifest = await wsStore!.getManifestMetaAsync(mKey);
          return hydrateExternalIterationFilesFromGitAsync({
            workspaceRoot: realWs,
            modelKey: mKey,
            candidateModelKeys: manifest?.migratedFromModelKeys,
            iterationId: iterId,
            missingFiles,
            logger,
          });
        },
      });
      if ((await wsStore.getModelInfoAsync(modelKey)) !== null) {
        await wsIndex.registerAsync(modelKey, realWs, info.absEntry);
      }

      const ops: string[] = [];
      if (conv.adoptedSubdirHistory) ops.push('adopted_subdir_history');
      if (conv.rekeyedFromModelKey) ops.push(`rekeyed_from:${conv.rekeyedFromModelKey.slice(0, 12)}`);
      if (conv.mergedLegacyStores > 0) ops.push(`merged_legacy_stores:${conv.mergedLegacyStores}`);
      if (conv.mergedIterations > 0) ops.push(`merged_iterations:${conv.mergedIterations}`);
      if (conv.upgradedBundles > 0) ops.push(`upgraded_bundles:${conv.upgradedBundles}`);
      if (conv.movedMeshes > 0) ops.push(`moved_meshes:${conv.movedMeshes}`);
      if (conv.migratedParamCount > 0) ops.push(`migrated_params:${conv.migratedParamCount}`);
      if (conv.committed) ops.push('git_committed');

      if (conv.changed) {
        report.modelsConverted++;
      } else {
        report.modelsSkipped++;
      }
      report.entries.push({
        modelKey,
        displayName: info.displayName,
        ...(info.absEntry ? { filePath: info.absEntry } : {}),
        operations: ops,
        changed: conv.changed,
        committed: conv.committed,
      });
    } catch (err) {
      report.modelsSkipped++;
      report.entries.push({
        modelKey,
        displayName: info.displayName,
        ...(info.absEntry ? { filePath: info.absEntry } : {}),
        operations: [],
        changed: false,
        committed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return report;
}
