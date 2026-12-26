// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  DeferredAssetStore,
  defaultDeferredAssetStore,
} from './deferredAssets.ts';
import type { IterationStore } from './iterationStore.ts';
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

export type ProgressReporter = (
  progress: number,
  total: number,
  message?: string
) => void;

/**
 * Injectable service context enabling full dependency injection and isolated
 * parallel in-process testing without relying on global mutable singletons.
 */
export interface ServerContext {
  getIterationStore(): IterationStore;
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

let cachedDefaultServerContext: ServerContext | null = null;

export function createServerContext(overrides: PartialServerContext = {}): ServerContext {
  const resolveStore =
    overrides.getIterationStore ??
    (overrides.iterationStore ? () => overrides.iterationStore! : getIterationStore);
  return {
    getIterationStore: resolveStore,
    authorizedProjects: overrides.authorizedProjects ?? defaultAuthorizedProjects,
    deferredAssets: overrides.deferredAssets ?? defaultDeferredAssetStore,
    logger: overrides.logger ?? defaultServerLogger,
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
