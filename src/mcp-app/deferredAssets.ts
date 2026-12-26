// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { createHash } from 'node:crypto';
import type { DiffComputationMode } from '../shared/protocol.ts';

export const MAX_INLINE_MESH_BYTES = 750 * 1024; // Stay well under Antigravity's 1 MiB trajectory step limit
export const SERVER_DEFERRED_CACHE_MAX_ENTRIES = 64;
export const SERVER_DEFERRED_CACHE_MAX_BYTES = 48 * 1024 * 1024; // 48 MiB
export const SERVER_ITER_DEFERRED_ID_RE = /^iter:([0-9a-f]{64}):(iter_\d{4,}_[0-9a-f]{8})$/;

export interface CachedDeferredAsset {
  mode: '3d' | '2d';
  format: 'off' | 'svg';
  dataText: string;
  byteSize: number;
}

export interface ServerDiffChannelBudgetResult {
  dataText?: string;
  headDataText?: string;
  unchangedDataText?: string;
  addedDataText?: string;
  removedDataText?: string;
  meshDeferred: boolean;
  deferredMeshId?: string;
  headMeshDeferred: boolean;
  deferredHeadMeshId?: string;
  unchangedMeshDeferred?: boolean;
  deferredUnchangedMeshId?: string;
  addedMeshDeferred?: boolean;
  deferredAddedMeshId?: string;
  removedMeshDeferred?: boolean;
  deferredRemovedMeshId?: string;
}

/**
 * Bounded LRU store for deferred OFF/SVG mesh payloads that exceed Antigravity's 1 MiB trajectory step limit.
 */
export class DeferredAssetStore {
  private readonly cache = new Map<string, CachedDeferredAsset>();
  private totalBytes = 0;
  private counter = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(
    maxEntries = SERVER_DEFERRED_CACHE_MAX_ENTRIES,
    maxBytes = SERVER_DEFERRED_CACHE_MAX_BYTES
  ) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
  }

  get size(): number {
    return this.cache.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(id: string): CachedDeferredAsset | undefined {
    const existing = this.cache.get(id);
    if (!existing) {
      return undefined;
    }
    this.cache.delete(id);
    this.cache.set(id, existing);
    return existing;
  }

  evictModel(modelKey: string): void {
    const prefix = `iter:${modelKey}:`;
    for (const [key, val] of this.cache.entries()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - val.byteSize);
      }
    }
  }

  put(
    asset: { mode: '3d' | '2d'; format: 'off' | 'svg'; dataText: string },
    explicitId?: string
  ): string {
    const id = explicitId || `mesh_${++this.counter}`;
    const byteSize = Math.max(64, Buffer.byteLength(asset.dataText, 'utf8'));

    const prev = this.cache.get(id);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.byteSize);
      this.cache.delete(id);
    }

    while (
      this.cache.size > 0 &&
      (this.cache.size >= this.maxEntries || this.totalBytes + byteSize > this.maxBytes)
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.cache.get(oldestKey)!;
      this.cache.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - oldest.byteSize);
    }

    this.cache.set(id, { ...asset, byteSize });
    this.totalBytes += byteSize;
    return id;
  }

  clear(): void {
    this.cache.clear();
    this.totalBytes = 0;
  }
}

export const defaultDeferredAssetStore = new DeferredAssetStore();

export function serverGetDeferredAsset(id: string): CachedDeferredAsset | undefined {
  return defaultDeferredAssetStore.get(id);
}

export function serverEvictModelDeferredAssets(modelKey: string): void {
  defaultDeferredAssetStore.evictModel(modelKey);
}

export function cacheDeferredAsset(
  asset: { mode: '3d' | '2d'; format: 'off' | 'svg'; dataText: string },
  explicitId?: string
): string {
  return defaultDeferredAssetStore.put(asset, explicitId);
}

export function serverMakeDiffDeferredKey(dataText: string, role: string): string {
  const digest = createHash('sha256').update(dataText, 'utf8').digest('hex').slice(0, 16);
  return `diff:${digest}:${role}`;
}

export function serverApplyDiffInlineBudget(
  params: {
    mode: '3d' | '2d';
    format: 'off' | 'svg';
    computationMode: DiffComputationMode;
    omitLargeMesh: boolean;
    afterText: string;
    beforeText: string;
    unchangedText?: string;
    addedText?: string;
    removedText?: string;
    afterDeferredKey?: string;
    beforeDeferredKey?: string;
  },
  store: DeferredAssetStore = defaultDeferredAssetStore,
  maxInlineBytes = MAX_INLINE_MESH_BYTES
): ServerDiffChannelBudgetResult {
  const isCsg3 = params.computationMode === 'csg3';
  const unchangedStr = isCsg3 ? (params.unchangedText ?? '') : undefined;
  const addedStr = isCsg3 ? (params.addedText ?? '') : undefined;
  const removedStr = isCsg3 ? (params.removedText ?? '') : undefined;

  let totalBytes =
    Buffer.byteLength(params.afterText, 'utf8') + Buffer.byteLength(params.beforeText, 'utf8');
  if (unchangedStr) totalBytes += Buffer.byteLength(unchangedStr, 'utf8');
  if (addedStr) totalBytes += Buffer.byteLength(addedStr, 'utf8');
  if (removedStr) totalBytes += Buffer.byteLength(removedStr, 'utf8');

  if (!params.omitLargeMesh || totalBytes <= maxInlineBytes) {
    return {
      dataText: params.afterText,
      headDataText: params.beforeText,
      ...(isCsg3
        ? {
            unchangedDataText: unchangedStr,
            addedDataText: addedStr,
            removedDataText: removedStr,
            unchangedMeshDeferred: false,
            addedMeshDeferred: false,
            removedMeshDeferred: false,
          }
        : {}),
      meshDeferred: false,
      headMeshDeferred: false,
    };
  }

  const afterKey = params.afterDeferredKey || serverMakeDiffDeferredKey(params.afterText, 'after');
  const beforeKey =
    params.beforeDeferredKey || serverMakeDiffDeferredKey(params.beforeText, 'before');

  const deferredMeshId = store.put(
    { mode: params.mode, format: params.format, dataText: params.afterText },
    afterKey
  );
  const deferredHeadMeshId = store.put(
    { mode: params.mode, format: params.format, dataText: params.beforeText },
    beforeKey
  );

  const out: ServerDiffChannelBudgetResult = {
    dataText: undefined,
    headDataText: undefined,
    meshDeferred: true,
    deferredMeshId,
    headMeshDeferred: true,
    deferredHeadMeshId,
  };

  if (isCsg3) {
    if (unchangedStr && unchangedStr.length > 0) {
      out.unchangedDataText = undefined;
      out.unchangedMeshDeferred = true;
      out.deferredUnchangedMeshId = store.put(
        { mode: params.mode, format: params.format, dataText: unchangedStr },
        serverMakeDiffDeferredKey(unchangedStr, 'unchanged')
      );
    } else {
      out.unchangedDataText = '';
      out.unchangedMeshDeferred = false;
    }

    if (addedStr && addedStr.length > 0) {
      out.addedDataText = undefined;
      out.addedMeshDeferred = true;
      out.deferredAddedMeshId = store.put(
        { mode: params.mode, format: params.format, dataText: addedStr },
        serverMakeDiffDeferredKey(addedStr, 'added')
      );
    } else {
      out.addedDataText = '';
      out.addedMeshDeferred = false;
    }

    if (removedStr && removedStr.length > 0) {
      out.removedDataText = undefined;
      out.removedMeshDeferred = true;
      out.deferredRemovedMeshId = store.put(
        { mode: params.mode, format: params.format, dataText: removedStr },
        serverMakeDiffDeferredKey(removedStr, 'removed')
      );
    } else {
      out.removedDataText = '';
      out.removedMeshDeferred = false;
    }
  }

  return out;
}
