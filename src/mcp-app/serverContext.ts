// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DeferredAssetStore,
  defaultDeferredAssetStore,
} from './deferredAssets.ts';
import {
  IterationStore,
  computeModelKey,
  type LoadedIterationRecord,
  type StoredModelInfo,
} from './iterationStore.ts';
import { ServerLogger, defaultServerLogger } from './logger.ts';
import {
  AuthorizedProjectRegistry,
  defaultAuthorizedProjects,
} from './pathSecurity.ts';
import { getViewerHtml } from './standaloneHtml.ts';
import type { WasmWorkerPool } from './wasmEngine.ts';
import {
  getIterationStore,
  getWasmPool,
  getWasmPoolIfInitialized,
} from './wasmRuntime.ts';
import { resolveWorkspaceRootAsync } from './workspaceDeps.ts';
import {
  WORKSPACE_HISTORY_DIR_NAME,
  WorkspaceHistoryIndex,
  commitWorkspaceHistoryAsync,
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
  }): Promise<ResolvedIterationStoreHandle>;
  resolveAuthorizedEntryPath(modelKey?: string, projectId?: string): string | undefined;
  findModelAcrossStores(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean }
  ): { model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null;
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

export function createServerContext(overrides: PartialServerContext = {}): ServerContext {
  const resolveStore =
    overrides.getIterationStore ??
    (overrides.iterationStore ? () => overrides.iterationStore! : getIterationStore);
  const authorizedProjects = overrides.authorizedProjects ?? defaultAuthorizedProjects;
  const deferredAssets = overrides.deferredAssets ?? defaultDeferredAssetStore;
  const logger = overrides.logger ?? defaultServerLogger;

  const workspaceStores = new Map<string, IterationStore>();
  let cachedIndexRoot: string | null = null;
  let cachedIndex: WorkspaceHistoryIndex | null = null;

  const getWorkspaceIndex = (): WorkspaceHistoryIndex => {
    const baseRoot = resolveStore().rootDir;
    if (!cachedIndex || cachedIndexRoot !== baseRoot) {
      cachedIndexRoot = baseRoot;
      cachedIndex = new WorkspaceHistoryIndex(baseRoot);
    }
    return cachedIndex;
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
    expectedModelKey: string
  ): string | undefined => {
    if (!candidatePath || !existsSync(candidatePath)) {
      return undefined;
    }
    try {
      const canonical = realpathSync(candidatePath);
      if (!canonical.toLowerCase().endsWith('.scad')) {
        return undefined;
      }
      if (computeModelKey({ filePath: canonical }).modelKey !== expectedModelKey) {
        return undefined;
      }
      return canonical;
    } catch {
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
    if (modelKey) {
      const indexed = getWorkspaceIndex().lookup(modelKey);
      const validIndexed = validateStoredScadPathForModel(indexed?.filePath, modelKey);
      if (validIndexed) {
        return validIndexed;
      }
      if (indexed?.workspaceRoot) {
        const histDir = join(indexed.workspaceRoot, WORKSPACE_HISTORY_DIR_NAME);
        if (existsSync(histDir)) {
          try {
            const wsStore = getOrCreateWorkspaceStore(indexed.workspaceRoot);
            const info = wsStore.getModelInfo(modelKey);
            const validInfo = validateStoredScadPathForModel(info?.filePath, modelKey);
            if (validInfo) {
              return validInfo;
            }
          } catch {
            // Skip unsafe/unreadable workspace history root
          }
        }
      }
    }
    return undefined;
  };

  const resolveIterationStoreForModelAsync = async (params: {
    absEntry?: string;
    workspaceRoot?: string;
    modelKey?: string;
    projectId?: string;
    ensureGit?: boolean;
  }): Promise<ResolvedIterationStoreHandle> => {
    const defaultStore = resolveStore();
    const wsIndex = getWorkspaceIndex();

    const effectiveEntry =
      params.absEntry ??
      (params.projectId ? authorizedProjects.get(params.projectId) : undefined) ??
      (params.modelKey ? wsIndex.lookup(params.modelKey)?.filePath : undefined);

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
    if (!targetWsRoot && params.modelKey) {
      const indexed = wsIndex.lookup(params.modelKey);
      if (indexed?.workspaceRoot && existsSync(join(indexed.workspaceRoot, WORKSPACE_HISTORY_DIR_NAME))) {
        targetWsRoot = indexed.workspaceRoot;
      }
    }

    const defaultLoadIterationAsync = async (
      mKey: string,
      iterId: string
    ): Promise<LoadedIterationRecord | null> => defaultStore.getIteration(mKey, iterId);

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

    if (params.ensureGit) {
      await ensureWorkspaceGitRepoAsync(realWs, logger);
    } else if (!existsSync(join(realWs, WORKSPACE_HISTORY_DIR_NAME))) {
      // Read-only lookup on a workspace that hasn't initialized .openscad_history yet:
      // if legacy history exists in defaultStore, initialize .openscad_history and migrate it!
      if (params.modelKey && defaultStore.getModelInfo(params.modelKey)) {
        await ensureWorkspaceGitRepoAsync(realWs, logger);
      } else {
        return {
          store: defaultStore,
          workspaceRoot: realWs,
          isWorkspaceHistory: false,
          commitHistoryAsync: async () => null,
          loadIterationAsync: defaultLoadIterationAsync,
        };
      }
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

    const commitHistoryAsync = async (
      commitMessage: string,
      modelKeyOverride?: string
    ): Promise<CommitWorkspaceHistoryResult | null> => {
      return commitWorkspaceHistoryAsync({
        workspaceRoot: realWs,
        modelKey: modelKeyOverride ?? params.modelKey,
        commitMessage,
        logger,
      });
    };

    const loadIterationAsync = async (
      mKey: string,
      iterId: string
    ): Promise<LoadedIterationRecord | null> => {
      const loaded = wsStore.getIteration(mKey, iterId);
      if (!loaded || !loaded.missingExternalFiles || loaded.missingExternalFiles.length === 0) {
        return loaded;
      }
      const recovered = await hydrateExternalIterationFilesFromGitAsync({
        workspaceRoot: realWs,
        modelKey: mKey,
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
        return wsStore.getIteration(mKey, iterId) ?? loaded;
      }
      return loaded;
    };

    if (params.modelKey) {
      wsIndex.register(params.modelKey, realWs, effectiveEntry);
      // Seamlessly migrate any pre-existing history from ${PLUGIN_DATA}/iterations into .openscad_history
      if (wsStore.getModelInfo(params.modelKey) === null && defaultStore.getModelInfo(params.modelKey)) {
        const migrated = await wsStore.migrateModelFromLegacyStoreAsync(defaultStore, params.modelKey);
        if (migrated) {
          await commitHistoryAsync(
            'openscad: migrate existing design history into .openscad_history',
            params.modelKey
          );
        }
      }
    }

    return {
      store: wsStore,
      workspaceRoot: realWs,
      isWorkspaceHistory: true,
      commitHistoryAsync,
      loadIterationAsync,
    };
  };

  const findModelAcrossStores = (
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean }
  ): { model: StoredModelInfo; store: IterationStore; workspaceRoot?: string } | null => {
    const candidateRoots = new Set<string>();
    const envWsRoot = process.env.OPENSCAD_WORKSPACE_ROOT?.trim();
    if (envWsRoot && existsSync(join(envWsRoot, WORKSPACE_HISTORY_DIR_NAME))) {
      candidateRoots.add(envWsRoot);
    }
    for (const root of getWorkspaceIndex().listWorkspaceRoots()) {
      if (existsSync(join(root, WORKSPACE_HISTORY_DIR_NAME))) {
        candidateRoots.add(root);
      }
    }

    for (const wsRoot of candidateRoots) {
      try {
        const wsStore = getOrCreateWorkspaceStore(wsRoot);
        const match = wsStore.findModelByDisplayName(displayName, sourceCode, options);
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
    const fallbackMatch = defaultStore.findModelByDisplayName(displayName, sourceCode, options);
    if (fallbackMatch) {
      return { model: fallbackMatch, store: defaultStore };
    }
    return null;
  };

  return {
    getIterationStore: resolveStore,
    resolveIterationStoreForModelAsync,
    resolveAuthorizedEntryPath,
    findModelAcrossStores,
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
