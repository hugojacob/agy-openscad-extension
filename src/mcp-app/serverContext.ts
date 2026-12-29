// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  DeferredAssetStore,
  defaultDeferredAssetStore,
} from './deferredAssets.ts';
import {
  ensureModelHistoryConvertedAsync,
  probeLegacyCacheRootAsync,
  type ModelHistoryConversionReport,
} from './historyMigrationService.ts';
import {
  IterationStore,
  computeModelKey,
  isValidModelKey,
  type LoadedIterationRecord,
  type StoredModelInfo,
} from './iterationStore.ts';
import { iterStoreSha256Hex } from './iterationStoreFs.ts';
import { iterStoreIsMarkerClearedFor } from './iterationStoreSanitizers.ts';
import { ServerLogger, defaultServerLogger } from './logger.ts';
import {
  AuthorizedProjectRegistry,
  defaultAuthorizedProjects,
  isWithinRealRoot,
} from './pathSecurity.ts';
import { getViewerHtml } from './standaloneHtml.ts';
import type { WasmWorkerPool } from './wasmEngine.ts';
import {
  getIterationStore,
  getWasmPool,
  getWasmPoolIfInitialized,
} from './wasmRuntime.ts';
import {
  resolveCachedGitTopLevelAsync,
  resolveWorkspaceRootAsync,
} from './workspaceDeps.ts';
import {
  WORKSPACE_HISTORY_DIR_NAME,
  WorkspaceHistoryIndex,
  commitWorkspaceHistoryAsync,
  commitWorkspaceHistorySeriesAsync,
  ensureWorkspaceGitRepoAsync,
  hydrateExternalIterationFilesFromGitAsync,
  type CommitWorkspaceHistoryResult,
} from './workspaceHistoryGit.ts';

export type ProgressReporter = (
  progress: number,
  total: number,
  message?: string
) => void;

export interface ResolvedIterationStoreHandle {
  store: IterationStore;
  workspaceRoot?: string;
  isWorkspaceHistory: boolean;
  commitHistoryAsync(
    commitMessage: string,
    modelKey?: string
  ): Promise<CommitWorkspaceHistoryResult | null>;
  loadIterationAsync(
    modelKey: string,
    iterationId: string
  ): Promise<LoadedIterationRecord | null>;
}

/**
 * Injectable service context enabling full dependency injection and isolated
 * parallel in-process testing without relying on global mutable singletons.
 */
export interface ServerContext {
  getIterationStore(): IterationStore;
  resolveIterationStoreForModelAsync(params: {
    absEntry?: string;
    workspaceRoot?: string;
    modelKey?: string;
    projectId?: string;
    ensureGit?: boolean;
    allowLegacyMigration?: boolean;
  }): Promise<ResolvedIterationStoreHandle>;
  convertModelHistoryAsync(params: {
    absEntry?: string;
    workspaceRoot?: string;
    modelKey: string;
    projectId?: string;
  }): Promise<ModelHistoryConversionReport | null>;
  tombstoneClearedLegacyHistoryAsync(
    modelKeys: readonly string[],
    workspaceRoot?: string
  ): Promise<void>;
  resolveAuthorizedEntryPath(modelKey?: string, projectId?: string): string | undefined;
  resolveAuthorizedEntryPathAsync(modelKey?: string, projectId?: string): Promise<string | undefined>;
  findModelAcrossStores(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean; allowActiveWorkspaceNameFallback?: boolean }
  ): { model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null;
  findModelAcrossStoresAsync(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean; allowActiveWorkspaceNameFallback?: boolean }
  ): Promise<{ model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null>;
  authorizedProjects: AuthorizedProjectRegistry;
  deferredAssets: DeferredAssetStore;
  logger: ServerLogger;
  getViewerHtml(): string;
  getWasmPool(): WasmWorkerPool;
  getWasmPoolIfInitialized(): WasmWorkerPool | null;
}

export interface PartialServerContext {
  iterationStore?: IterationStore;
  getIterationStore?: () => IterationStore;
  authorizedProjects?: AuthorizedProjectRegistry;
  deferredAssets?: DeferredAssetStore;
  logger?: ServerLogger;
  getViewerHtml?: () => string;
  getWasmPool?: () => WasmWorkerPool;
  getWasmPoolIfInitialized?: () => WasmWorkerPool | null;
}

const MAX_CACHED_WORKSPACE_STORES = 32;

let cachedDefaultServerContext: ServerContext | null = null;

async function scPathExistsAsync(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function createServerContext(overrides: PartialServerContext = {}): ServerContext {
  const resolveStore =
    overrides.getIterationStore ??
    (overrides.iterationStore ? () => overrides.iterationStore! : getIterationStore);
  const isIsolatedStore = Boolean(overrides.iterationStore || overrides.getIterationStore);
  const authorizedProjects = overrides.authorizedProjects ?? defaultAuthorizedProjects;
  const deferredAssets = overrides.deferredAssets ?? defaultDeferredAssetStore;
  const logger = overrides.logger ?? defaultServerLogger;

  const workspaceStores = new Map<string, IterationStore>();
  let cachedIndexRoot: string | null = null;
  let cachedIndex: WorkspaceHistoryIndex | null = null;
  let cachedOsCacheProbeRoot: string | null = null;
  let cachedOsCacheStore: IterationStore | null = null;

  const getWorkspaceIndex = (): WorkspaceHistoryIndex => {
    const baseRoot = resolveStore().rootDir;
    if (!cachedIndex || cachedIndexRoot !== baseRoot) {
      cachedIndexRoot = baseRoot;
      cachedIndex = new WorkspaceHistoryIndex(baseRoot);
    }
    return cachedIndex;
  };

  const getExtraLegacyStoresAsync = async (): Promise<IterationStore[]> => {
    const baseRoot = resolveStore().rootDir;
    if (cachedOsCacheProbeRoot !== baseRoot) {
      cachedOsCacheProbeRoot = baseRoot;
      const cacheRoot = await probeLegacyCacheRootAsync({
        defaultStoreRoot: baseRoot,
        isIsolatedStore,
      });
      cachedOsCacheStore = cacheRoot ? new IterationStore({ rootDir: cacheRoot }) : null;
    }
    return cachedOsCacheStore ? [cachedOsCacheStore] : [];
  };

  const getOrCreateWorkspaceStore = (realWorkspaceRoot: string): IterationStore => {
    const canonicalWsRoot = realpathSync(realWorkspaceRoot);
    const historyDir = join(canonicalWsRoot, WORKSPACE_HISTORY_DIR_NAME);
    try {
      const st = lstatSync(historyDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          `Refusing to open symlinked or non-directory workspace history root: "${historyDir}"`
        );
      }
      if (realpathSync(historyDir) !== historyDir) {
        throw new Error(
          `Refusing to open workspace history root resolving outside workspace: "${historyDir}"`
        );
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    const existing = workspaceStores.get(historyDir);
    if (existing) {
      workspaceStores.delete(historyDir);
      workspaceStores.set(historyDir, existing);
      return existing;
    }
    const created = new IterationStore({
      rootDir: historyDir,
      compressBundles: false,
      meshSubdir: 'cache',
      externalizeFiles: true,
    });
    workspaceStores.set(historyDir, created);
    while (workspaceStores.size > MAX_CACHED_WORKSPACE_STORES) {
      const oldest = workspaceStores.keys().next().value;
      if (oldest === undefined) break;
      workspaceStores.delete(oldest);
    }
    return created;
  };

  const validateStoredScadPathForModel = (
    candidatePath: string | undefined,
    expectedModelKey: string,
    expectedWorkspaceRoot?: string
  ): string | undefined => {
    if (!candidatePath || !existsSync(candidatePath)) {
      return undefined;
    }
    try {
      const canonical = realpathSync(candidatePath);
      if (!canonical.toLowerCase().endsWith('.scad')) {
        return undefined;
      }
      if (expectedWorkspaceRoot) {
        const canonicalRoot = realpathSync(expectedWorkspaceRoot);
        if (!isWithinRealRoot(canonicalRoot, canonical)) {
          return undefined;
        }
      }
      if (computeModelKey({ filePath: canonical }).modelKey === expectedModelKey) {
        return canonical;
      }
      // Allow symlink-aliased or case-variant paths strictly contained inside expectedWorkspaceRoot
      if (expectedWorkspaceRoot) {
        const rawResolved = resolve(candidatePath);
        if (iterStoreSha256Hex(`file:${rawResolved}`) === expectedModelKey) {
          return canonical;
        }
        if (
          (process.platform === 'darwin' || process.platform === 'win32') &&
          (iterStoreSha256Hex(`file:${canonical.toLowerCase()}`) === expectedModelKey ||
            iterStoreSha256Hex(`file:${rawResolved.toLowerCase()}`) === expectedModelKey)
        ) {
          return canonical;
        }
      }
      return undefined;
    } catch (err) {
      logger.debug('Skipped invalid stored .scad path candidate', {
        component: 'serverContext',
        candidatePath,
        error: err,
      });
      return undefined;
    }
  };

  const resolveAuthorizedEntryPath = (
    modelKey?: string,
    projectId?: string
  ): string | undefined => {
    const defaultStore = resolveStore();
    const direct = authorizedProjects.resolveForModel(modelKey ?? '', projectId, defaultStore);
    if (direct) return direct;
    if (modelKey && isValidModelKey(modelKey)) {
      const indexed = getWorkspaceIndex().lookup(modelKey);
      const validIndexed = validateStoredScadPathForModel(
        indexed?.filePath,
        modelKey,
        indexed?.workspaceRoot
      );
      if (validIndexed) {
        return validIndexed;
      }
      const candidateRoots = [
        indexed?.workspaceRoot,
        process.env.OPENSCAD_WORKSPACE_ROOT?.trim(),
      ].filter((r): r is string => Boolean(r));
      for (const root of candidateRoots) {
        const histDir = join(root, WORKSPACE_HISTORY_DIR_NAME);
        if (existsSync(histDir)) {
          try {
            const wsStore = getOrCreateWorkspaceStore(root);
            const info = wsStore.getModelInfo(modelKey);
            const validInfo = validateStoredScadPathForModel(info?.filePath, modelKey, root);
            if (validInfo) {
              return validInfo;
            }
          } catch (err) {
            logger.debug('Skipped unsafe/unreadable workspace history root during path lookup', {
              component: 'serverContext',
              root,
              error: err,
            });
          }
        }
      }
    }
    return undefined;
  };

  const makeWorkspaceHandle = (
    realWs: string,
    wsStore: IterationStore,
    defaultModelKey?: string
  ): ResolvedIterationStoreHandle => {
    const commitHistoryAsync = async (
      commitMessage: string,
      modelKeyOverride?: string
    ): Promise<CommitWorkspaceHistoryResult | null> => {
      return commitWorkspaceHistoryAsync({
        workspaceRoot: realWs,
        modelKey: modelKeyOverride ?? defaultModelKey,
        commitMessage,
        logger,
      });
    };

    const loadIterationAsync = async (
      mKey: string,
      iterId: string
    ): Promise<LoadedIterationRecord | null> => {
      const loaded = await wsStore.getIterationAsync(mKey, iterId);
      if (!loaded || !loaded.missingExternalFiles || loaded.missingExternalFiles.length === 0) {
        return loaded;
      }
      const manifest = await wsStore.getManifestMetaAsync(mKey);
      const recovered = await hydrateExternalIterationFilesFromGitAsync({
        workspaceRoot: realWs,
        modelKey: mKey,
        candidateModelKeys: manifest?.migratedFromModelKeys,
        iterationId: iterId,
        missingFiles: loaded.missingExternalFiles,
        logger,
      });
      if (recovered.length > 0) {
        try {
          await wsStore.cacheExternalIterationFilesAsync(mKey, iterId, recovered);
        } catch (err) {
          logger.debug('Could not cache Git-hydrated iteration files locally', {
            component: 'serverContext',
            modelKey: mKey,
            iterationId: iterId,
            error: err,
          });
        }
        return (await wsStore.getIterationAsync(mKey, iterId)) ?? loaded;
      }
      return loaded;
    };

    return {
      store: wsStore,
      workspaceRoot: realWs,
      isWorkspaceHistory: true,
      commitHistoryAsync,
      loadIterationAsync,
    };
  };

  const findReadOnlySubdirHistoryRootAsync = async (
    realWs: string,
    absEntry: string,
    modelKey?: string
  ): Promise<string | null> => {
    let realEntry: string;
    try {
      realEntry = await realpath(absEntry);
    } catch {
      return null;
    }
    if (!isWithinRealRoot(realWs, realEntry)) return null;
    let cursor = dirname(realEntry);
    let depth = 0;
    while (depth < 16 && cursor !== realWs && isWithinRealRoot(realWs, cursor)) {
      const histDir = join(cursor, WORKSPACE_HISTORY_DIR_NAME);
      try {
        const st = await lstat(histDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          if (!modelKey) return cursor;
          const subStore = getOrCreateWorkspaceStore(cursor);
          if (await subStore.getModelInfoAsync(modelKey)) {
            return cursor;
          }
        }
      } catch {
        // Ignore missing subdir history
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
      depth++;
    }
    return null;
  };

  const resolveIterationStoreForModelAsync = async (params: {
    absEntry?: string;
    workspaceRoot?: string;
    modelKey?: string;
    projectId?: string;
    ensureGit?: boolean;
    allowLegacyMigration?: boolean;
  }): Promise<ResolvedIterationStoreHandle> => {
    const defaultStore = resolveStore();
    const wsIndex = getWorkspaceIndex();
    const allowMigration = params.allowLegacyMigration ?? Boolean(params.ensureGit);

    const indexedLookup = params.modelKey ? wsIndex.lookup(params.modelKey) : undefined;
    const validatedIndexedEntry =
      params.modelKey && indexedLookup
        ? validateStoredScadPathForModel(
            indexedLookup.filePath,
            params.modelKey,
            indexedLookup.workspaceRoot
          )
        : undefined;

    const effectiveEntry =
      params.absEntry ??
      (params.projectId ? authorizedProjects.get(params.projectId) : undefined) ??
      validatedIndexedEntry;

    let targetWsRoot = params.workspaceRoot;
    if (!targetWsRoot && effectiveEntry) {
      try {
        targetWsRoot = await resolveWorkspaceRootAsync(effectiveEntry);
      } catch (err) {
        logger.debug('Falling back to default iteration store (could not resolve workspaceRoot)', {
          component: 'serverContext',
          entry: effectiveEntry,
          error: err,
        });
      }
    }
    if (!targetWsRoot && indexedLookup?.workspaceRoot) {
      if (await scPathExistsAsync(join(indexedLookup.workspaceRoot, WORKSPACE_HISTORY_DIR_NAME))) {
        targetWsRoot = indexedLookup.workspaceRoot;
      }
    }

    const defaultLoadIterationAsync = async (
      mKey: string,
      iterId: string
    ): Promise<LoadedIterationRecord | null> => defaultStore.getIterationAsync(mKey, iterId);

    if (!targetWsRoot) {
      return {
        store: defaultStore,
        isWorkspaceHistory: false,
        commitHistoryAsync: async () => null,
        loadIterationAsync: defaultLoadIterationAsync,
      };
    }

    let realWs: string;
    try {
      realWs = await realpath(targetWsRoot);
    } catch {
      return {
        store: defaultStore,
        isWorkspaceHistory: false,
        commitHistoryAsync: async () => null,
        loadIterationAsync: defaultLoadIterationAsync,
      };
    }

    let gitAvailable = false;
    if (allowMigration) {
      const gitRes = await ensureWorkspaceGitRepoAsync(realWs, logger);
      gitAvailable = gitRes.ok;
      if (!gitRes.ok && !gitRes.historyDir) {
        logger.warn('Workspace .openscad_history unavailable; falling back to default store', {
          component: 'serverContext',
          workspaceRoot: realWs,
          reason: gitRes.reason,
        });
        return {
          store: defaultStore,
          workspaceRoot: realWs,
          isWorkspaceHistory: false,
          commitHistoryAsync: async () => null,
          loadIterationAsync: defaultLoadIterationAsync,
        };
      }
    } else if (!(await scPathExistsAsync(join(realWs, WORKSPACE_HISTORY_DIR_NAME)))) {
      // Read-only lookup on a workspace without `.openscad_history` yet:
      // ZERO disk mutation, ZERO `git init`, ZERO `mkdir`!
      // Check if a subdir `.openscad_history` already holds this model (e.g. after parent `git init`),
      // otherwise read directly from `defaultStore`.
      if (effectiveEntry) {
        const subRoot = await findReadOnlySubdirHistoryRootAsync(realWs, effectiveEntry, params.modelKey);
        if (subRoot) {
          try {
            const subStore = getOrCreateWorkspaceStore(subRoot);
            return makeWorkspaceHandle(subRoot, subStore, params.modelKey);
          } catch (err) {
            logger.debug('Skipped unreadable subdir .openscad_history during read-only lookup', {
              component: 'serverContext',
              subRoot,
              error: err,
            });
          }
        }
      }
      return {
        store: defaultStore,
        workspaceRoot: realWs,
        isWorkspaceHistory: false,
        commitHistoryAsync: async () => null,
        loadIterationAsync: defaultLoadIterationAsync,
      };
    }

    let wsStore: IterationStore;
    try {
      wsStore = getOrCreateWorkspaceStore(realWs);
    } catch (err) {
      logger.warn('Could not open workspace .openscad_history store; falling back to default store', {
        component: 'serverContext',
        workspaceRoot: realWs,
        error: err,
      });
      return {
        store: defaultStore,
        isWorkspaceHistory: false,
        commitHistoryAsync: async () => null,
        loadIterationAsync: defaultLoadIterationAsync,
      };
    }

    const handle = makeWorkspaceHandle(realWs, wsStore, params.modelKey);

    if (params.modelKey && isValidModelKey(params.modelKey)) {
      if (allowMigration) {
        const extraLegacyStores = await getExtraLegacyStoresAsync();
        await ensureModelHistoryConvertedAsync({
          wsStore,
          defaultStore,
          extraLegacyStores,
          workspaceRoot: realWs,
          modelKey: params.modelKey,
          absEntry: effectiveEntry,
          backfillMissingParameters: false,
          logger,
          commitSeriesAsync: gitAvailable
            ? (snapshots, prefix) =>
                commitWorkspaceHistorySeriesAsync({
                  workspaceRoot: realWs,
                  modelKey: params.modelKey!,
                  snapshots,
                  commitMessagePrefix: prefix,
                  logger,
                })
            : undefined,
          hydrateFromGitAsync: async (mKey, iterId, missingFiles) => {
            const manifest = await wsStore.getManifestMetaAsync(mKey);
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
        await wsIndex.registerAsync(params.modelKey, realWs, effectiveEntry);
      } else {
        // Read-only path: if wsStore doesn't have this model yet, fall back read-only to
        // a subdir `.openscad_history` or `defaultStore` (if un-cleared) without mutating disk.
        const wsHasModel = (await wsStore.getModelInfoAsync(params.modelKey)) !== null;
        if (!wsHasModel) {
          if (effectiveEntry) {
            const subRoot = await findReadOnlySubdirHistoryRootAsync(
              realWs,
              effectiveEntry,
              params.modelKey
            );
            if (subRoot) {
              try {
                return makeWorkspaceHandle(subRoot, getOrCreateWorkspaceStore(subRoot), params.modelKey);
              } catch (err) {
                logger.debug('Skipped unreadable subdir .openscad_history fallback', {
                  component: 'serverContext',
                  subRoot,
                  error: err,
                });
              }
            }
          }
          const defaultManifest = await defaultStore.getManifestMetaAsync(params.modelKey);
          if (defaultManifest) {
            const marker = await defaultStore.readMigrationMarkerAsync(params.modelKey);
            if (!iterStoreIsMarkerClearedFor(marker, defaultManifest.updatedAt, realWs)) {
              return {
                store: defaultStore,
                workspaceRoot: realWs,
                isWorkspaceHistory: false,
                commitHistoryAsync: async () => null,
                loadIterationAsync: defaultLoadIterationAsync,
              };
            }
          }
        }
      }
    }

    return handle;
  };

  const convertModelHistoryAsync = async (params: {
    absEntry?: string;
    workspaceRoot?: string;
    modelKey: string;
    projectId?: string;
  }): Promise<ModelHistoryConversionReport | null> => {
    if (!isValidModelKey(params.modelKey)) return null;
    const defaultStore = resolveStore();
    const wsIndex = getWorkspaceIndex();
    const effectiveEntry =
      params.absEntry ??
      (params.projectId ? authorizedProjects.get(params.projectId) : undefined);

    let targetWsRoot = params.workspaceRoot;
    if (!targetWsRoot && effectiveEntry) {
      try {
        targetWsRoot = await resolveWorkspaceRootAsync(effectiveEntry);
      } catch (err) {
        logger.debug('Could not resolve workspaceRoot during history conversion', {
          component: 'serverContext',
          entry: effectiveEntry,
          error: err,
        });
        targetWsRoot = undefined;
      }
    }
    if (!targetWsRoot) {
      const indexed = wsIndex.lookup(params.modelKey);
      if (indexed?.workspaceRoot) {
        targetWsRoot = indexed.workspaceRoot;
      }
    }
    if (!targetWsRoot) return null;

    let realWs: string;
    try {
      realWs = await realpath(targetWsRoot);
    } catch {
      return null;
    }

    const gitRes = await ensureWorkspaceGitRepoAsync(realWs, logger);
    if (!gitRes.ok && !gitRes.historyDir) {
      return null;
    }
    const wsStore = getOrCreateWorkspaceStore(realWs);
    const extraLegacyStores = await getExtraLegacyStoresAsync();
    const conv = await ensureModelHistoryConvertedAsync({
      wsStore,
      defaultStore,
      extraLegacyStores,
      workspaceRoot: realWs,
      modelKey: params.modelKey,
      absEntry: effectiveEntry,
      logger,
      commitSeriesAsync: gitRes.ok
        ? (snapshots, prefix) =>
            commitWorkspaceHistorySeriesAsync({
              workspaceRoot: realWs,
              modelKey: params.modelKey,
              snapshots,
              commitMessagePrefix: prefix,
              logger,
            })
        : undefined,
      hydrateFromGitAsync: async (mKey, iterId, missingFiles) => {
        const manifest = await wsStore.getManifestMetaAsync(mKey);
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
    if ((await wsStore.getModelInfoAsync(params.modelKey)) !== null) {
      await wsIndex.registerAsync(params.modelKey, realWs, effectiveEntry);
    }
    return conv;
  };

  const tombstoneClearedLegacyHistoryAsync = async (
    modelKeys: readonly string[],
    workspaceRoot?: string
  ): Promise<void> => {
    const uniqueKeys = [...new Set(modelKeys.filter((k) => isValidModelKey(k)))];
    if (uniqueKeys.length === 0) return;
    let resolvedWsRoot = workspaceRoot;
    if (resolvedWsRoot) {
      try {
        resolvedWsRoot = await realpath(resolvedWsRoot);
      } catch {
        resolvedWsRoot = resolve(resolvedWsRoot);
      }
    }
    const defaultStore = resolveStore();
    const extraLegacyStores = await getExtraLegacyStoresAsync();
    const legacyStores: IterationStore[] = [defaultStore, ...extraLegacyStores];
    const now = Date.now();
    for (const ls of legacyStores) {
      for (const mKey of uniqueKeys) {
        try {
          if ((await ls.getModelInfoAsync(mKey)) !== null) {
            await ls.writeMigrationMarkerAsync(mKey, {
              schemaVersion: 1,
              modelKey: mKey,
              ...(resolvedWsRoot ? { migratedToWorkspaceRoot: resolvedWsRoot } : {}),
              migratedToModelKey: uniqueKeys[0],
              migratedAt: now,
              clearedAt: now,
            });
          }
        } catch (err) {
          logger.debug('Skipped writing cleared tombstone to legacy store', {
            component: 'serverContext',
            legacyRoot: ls.rootDir,
            modelKey: mKey,
            error: err,
          });
        }
      }
    }
  };

  const findModelAcrossStores = (
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean; allowActiveWorkspaceNameFallback?: boolean }
  ): { model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null => {
    const activeRoots = new Set<string>();
    const otherRoots = new Set<string>();
    const addRoot = (rawRoot: string | undefined, target: Set<string>): void => {
      const trimmed = rawRoot?.trim();
      if (!trimmed || !existsSync(join(trimmed, WORKSPACE_HISTORY_DIR_NAME))) {
        return;
      }
      try {
        target.add(realpathSync(trimmed));
      } catch {
        // Ignore unresolvable candidate root
      }
    };
    addRoot(process.env.OPENSCAD_WORKSPACE_ROOT, activeRoots);
    for (const authPath of authorizedProjects.listPaths()) {
      addRoot(dirname(authPath), activeRoots);
    }
    for (const root of getWorkspaceIndex().listWorkspaceRoots()) {
      const trimmed = root.trim();
      if (!trimmed) continue;
      try {
        const real = realpathSync(trimmed);
        if (!activeRoots.has(real)) addRoot(real, otherRoots);
      } catch {
        // Ignore unresolvable root
      }
    }

    const strictSource = Boolean(options?.requireSourceMatch);
    const activeNameOnly: Array<{ model: StoredModelInfo; store: IterationStore; workspaceRoot: string }> = [];
    for (const wsRoot of activeRoots) {
      try {
        const wsStore = getOrCreateWorkspaceStore(wsRoot);
        if (options?.allowActiveWorkspaceNameFallback && !strictSource) {
          const sourceMatch = wsStore.findModelByDisplayName(displayName, sourceCode, {
            requireSourceMatch: true,
          });
          if (sourceMatch) {
            return { model: sourceMatch, store: wsStore, workspaceRoot: wsRoot };
          }
          const nameMatch = wsStore.findModelByDisplayName(displayName, sourceCode, {
            requireSourceMatch: false,
          });
          if (nameMatch) {
            activeNameOnly.push({ model: nameMatch, store: wsStore, workspaceRoot: wsRoot });
          }
          continue;
        }
        const match = wsStore.findModelByDisplayName(displayName, sourceCode, {
          requireSourceMatch: strictSource,
        });
        if (match) {
          return { model: match, store: wsStore, workspaceRoot: wsRoot };
        }
      } catch (err) {
        logger.debug('Skipped unreadable workspace .openscad_history during model lookup', {
          component: 'serverContext',
          wsRoot,
          error: err,
        });
      }
    }

    // Outside active workspace: always require source match when allowActiveWorkspaceNameFallback is enabled
    const nonActiveRequireSource = strictSource || Boolean(options?.allowActiveWorkspaceNameFallback);
    for (const wsRoot of otherRoots) {
      try {
        const wsStore = getOrCreateWorkspaceStore(wsRoot);
        const match = wsStore.findModelByDisplayName(displayName, sourceCode, {
          requireSourceMatch: nonActiveRequireSource,
        });
        if (match) {
          return { model: match, store: wsStore, workspaceRoot: wsRoot };
        }
      } catch (err) {
        logger.debug('Skipped unreadable workspace .openscad_history during model lookup', {
          component: 'serverContext',
          wsRoot,
          error: err,
        });
      }
    }

    const defaultStore = resolveStore();
    const fallbackMatch = defaultStore.findModelByDisplayName(displayName, sourceCode, {
      requireSourceMatch: nonActiveRequireSource,
    });
    if (fallbackMatch) {
      return { model: fallbackMatch, store: defaultStore };
    }
    if (options?.allowActiveWorkspaceNameFallback && activeNameOnly.length === 1) {
      return activeNameOnly[0];
    }
    return null;
  };

  const resolveAuthorizedEntryPathAsync = async (
    modelKey?: string,
    projectId?: string
  ): Promise<string | undefined> => {
    const defaultStore = resolveStore();
    if (projectId) {
      return authorizedProjects.resolveForModel(modelKey ?? '', projectId, defaultStore);
    }
    if (modelKey && isValidModelKey(modelKey)) {
      const inMemorySessionPath = authorizedProjects.findPathForModelKey(modelKey);
      if (inMemorySessionPath) {
        return inMemorySessionPath;
      }
      const defaultInfo = await defaultStore.getModelInfoAsync(modelKey);
      const validDefault = validateStoredScadPathForModel(defaultInfo?.filePath, modelKey);
      if (validDefault) return validDefault;

      const indexed = getWorkspaceIndex().lookup(modelKey);
      const validIndexed = validateStoredScadPathForModel(
        indexed?.filePath,
        modelKey,
        indexed?.workspaceRoot
      );
      if (validIndexed) return validIndexed;

      const candidateRoots = new Set<string>();
      if (indexed?.workspaceRoot) candidateRoots.add(indexed.workspaceRoot);
      const envWs = process.env.OPENSCAD_WORKSPACE_ROOT?.trim();
      if (envWs) candidateRoots.add(envWs);

      for (const root of candidateRoots) {
        const histDir = join(root, WORKSPACE_HISTORY_DIR_NAME);
        if (await scPathExistsAsync(histDir)) {
          try {
            const wsStore = getOrCreateWorkspaceStore(root);
            const info = await wsStore.getModelInfoAsync(modelKey);
            const validInfo = validateStoredScadPathForModel(info?.filePath, modelKey, root);
            if (validInfo) return validInfo;
          } catch (err) {
            logger.debug('Skipped unsafe/unreadable workspace history root during async path lookup', {
              component: 'serverContext',
              root,
              error: err,
            });
          }
        }
      }
    }
    return undefined;
  };

  const findModelAcrossStoresAsync = async (
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean; allowActiveWorkspaceNameFallback?: boolean }
  ): Promise<{ model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null> => {
    const activeRoots = new Set<string>();
    const otherRoots = new Set<string>();
    const addRootAsync = async (rawRoot: string | undefined, target: Set<string>): Promise<void> => {
      const trimmed = rawRoot?.trim();
      if (!trimmed) return;
      try {
        const real = await realpath(trimmed);
        const histDir = join(real, WORKSPACE_HISTORY_DIR_NAME);
        const st = await lstat(histDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          target.add(real);
        }
      } catch {
        // Ignore missing/unreadable candidate root
      }
    };

    await addRootAsync(process.env.OPENSCAD_WORKSPACE_ROOT, activeRoots);
    for (const authPath of authorizedProjects.listPaths()) {
      try {
        const ws = await resolveWorkspaceRootAsync(authPath);
        await addRootAsync(ws, activeRoots);
      } catch {
        await addRootAsync(dirname(authPath), activeRoots);
      }
    }

    for (const root of getWorkspaceIndex().listWorkspaceRoots()) {
      const trimmed = root.trim();
      if (!trimmed) continue;
      try {
        const real = await realpath(trimmed);
        if (!activeRoots.has(real)) {
          await addRootAsync(real, otherRoots);
        }
      } catch {
        // Ignore missing/unreadable indexed root
      }
    }

    // Also discover workspace roots referenced by legacy defaultStore manifests (e.g. cold restart)
    const defaultStore = resolveStore();
    const defaultModelPaths = await defaultStore.listModelFilePathsAsync();
    for (const p of defaultModelPaths) {
      const dir = dirname(p);
      let candidateWs: string | undefined;
      try {
        candidateWs = (await resolveCachedGitTopLevelAsync(dir)) ?? dir;
      } catch {
        candidateWs = dir;
      }
      if (candidateWs) {
        try {
          const realCandidate = await realpath(candidateWs);
          if (!activeRoots.has(realCandidate)) {
            await addRootAsync(realCandidate, otherRoots);
          }
        } catch {
          // Ignore deleted/unresolvable legacy workspace path
        }
      }
    }

    type ScoredCandidate = {
      model: StoredModelInfo;
      store: IterationStore;
      workspaceRoot?: string;
      score: number;
      matchedBySource: boolean;
      activeWorkspace: boolean;
      updatedAt: number;
    };

    const sourceMatched: ScoredCandidate[] = [];
    const activeNameOnly: ScoredCandidate[] = [];
    const anyNameOnly: ScoredCandidate[] = [];

    const considerStore = async (
      store: IterationStore,
      workspaceRoot: string | undefined,
      activeWorkspace: boolean
    ): Promise<void> => {
      const match = await store.findModelMatchByDisplayNameAsync(displayName, sourceCode, {
        requireSourceMatch: false,
      });
      if (!match) return;
      const candidate: ScoredCandidate = {
        model: match.model,
        store,
        workspaceRoot,
        score: match.score,
        matchedBySource: match.matchedBySource,
        activeWorkspace,
        updatedAt: match.updatedAt,
      };
      if (match.matchedBySource) {
        sourceMatched.push(candidate);
      } else if (activeWorkspace) {
        activeNameOnly.push(candidate);
      } else {
        anyNameOnly.push(candidate);
      }
    };

    for (const wsRoot of activeRoots) {
      try {
        await considerStore(getOrCreateWorkspaceStore(wsRoot), wsRoot, true);
      } catch (err) {
        logger.debug('Skipped unreadable active workspace .openscad_history during async lookup', {
          component: 'serverContext',
          wsRoot,
          error: err,
        });
      }
    }
    for (const wsRoot of otherRoots) {
      try {
        await considerStore(getOrCreateWorkspaceStore(wsRoot), wsRoot, false);
      } catch (err) {
        logger.debug('Skipped unreadable workspace .openscad_history during async lookup', {
          component: 'serverContext',
          wsRoot,
          error: err,
        });
      }
    }
    await considerStore(defaultStore, undefined, false);
    const extraLegacyStores = await getExtraLegacyStoresAsync();
    for (const extraStore of extraLegacyStores) {
      await considerStore(extraStore, undefined, false);
    }

    const pickBest = (list: ScoredCandidate[]): ScoredCandidate | null => {
      if (list.length === 0) return null;
      list.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.activeWorkspace !== b.activeWorkspace) return a.activeWorkspace ? -1 : 1;
        const aIsWs = a.workspaceRoot ? 1 : 0;
        const bIsWs = b.workspaceRoot ? 1 : 0;
        if (bIsWs !== aIsWs) return bIsWs - aIsWs;
        return b.updatedAt - a.updatedAt;
      });
      return list[0];
    };

    // Tier 1: Source-content match (exact, whitespace-normalized, or Jaccard >= 0.45) across all stores
    const bestSource = pickBest(sourceMatched);
    if (bestSource) {
      return {
        model: bestSource.model,
        store: bestSource.store,
        ...(bestSource.workspaceRoot ? { workspaceRoot: bestSource.workspaceRoot } : {}),
      };
    }

    if (options?.requireSourceMatch) {
      return null;
    }

    // Tier 2: Unambiguous active-workspace name-only fallback (NEVER crosses into unrelated projects)
    if (options?.allowActiveWorkspaceNameFallback) {
      if (activeNameOnly.length === 1) {
        const only = activeNameOnly[0];
        return {
          model: only.model,
          store: only.store,
          ...(only.workspaceRoot ? { workspaceRoot: only.workspaceRoot } : {}),
        };
      }
      return null;
    }

    // Legacy unconstrained caller fallback (e.g. unit tests calling without sourceCode)
    const bestName = pickBest([...activeNameOnly, ...anyNameOnly]);
    if (bestName) {
      return {
        model: bestName.model,
        store: bestName.store,
        ...(bestName.workspaceRoot ? { workspaceRoot: bestName.workspaceRoot } : {}),
      };
    }
    return null;
  };

  return {
    getIterationStore: resolveStore,
    resolveIterationStoreForModelAsync,
    convertModelHistoryAsync,
    tombstoneClearedLegacyHistoryAsync,
    resolveAuthorizedEntryPath,
    resolveAuthorizedEntryPathAsync,
    findModelAcrossStores,
    findModelAcrossStoresAsync,
    authorizedProjects,
    deferredAssets,
    logger,
    getViewerHtml: overrides.getViewerHtml ?? (() => getViewerHtml()),
    getWasmPool: overrides.getWasmPool ?? getWasmPool,
    getWasmPoolIfInitialized: overrides.getWasmPoolIfInitialized ?? getWasmPoolIfInitialized,
  };
}

export function getDefaultServerContext(): ServerContext {
  if (!cachedDefaultServerContext) {
    cachedDefaultServerContext = createServerContext();
  }
  return cachedDefaultServerContext;
}
