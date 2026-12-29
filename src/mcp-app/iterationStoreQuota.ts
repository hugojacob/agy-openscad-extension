// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, open, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tryReclaimStaleLockAsync, tryReclaimStaleLockSync } from './atomicFs.ts';
import {
  iterStoreAssertWithinRealRoot,
  iterStoreAssertWithinRealRootAsync,
  iterStoreMeasureDirBytes,
  iterStoreMeasureDirBytesAsync,
  iterStoreReadManifestAsync,
  iterStoreReadManifestSync,
  iterStoreReadPinsAsync,
  iterStoreReadPinsSync,
  iterStoreSafeRemoveDir,
  iterStoreSafeRemoveDirAsync,
  iterStoreSafeUnlink,
  iterStoreSafeUnlinkAsync,
  iterStoreUnlinkMeshFileAsync,
  iterStoreUnlinkMeshFileSync,
  iterStoreWriteFileAtomic,
  iterStoreWriteFileAtomicAsync,
} from './iterationStoreFs.ts';
import {
  ITERATION_SAFE_FILENAME_RE,
  isValidIterationId,
  isValidModelKey,
  type IterationStoreConfig,
  type StoredIterationMeta,
  type StoredModelManifest,
} from './iterationStoreTypes.ts';

const SIBLING_LOCK_STALE_MS = 10_000;
const SIBLING_LOCK_HARD_STALE_MS = 60_000;

interface QuotaLoadedModelState {
  modelKey: string;
  modelDir: string;
  itemsDir: string;
  manifest: StoredModelManifest;
  dirty: boolean;
  emptyAfterQuota: boolean;
}

interface AcquiredSiblingLock {
  modelDir: string;
  lockPath: string;
  token: string;
}

function tryAcquireSiblingLockSync(
  realRoot: string,
  modelDir: string
): { lockPath: string; token: string } | null {
  const lockPath = join(modelDir, '.manifest.lock');
  iterStoreAssertWithinRealRoot(realRoot, lockPath);
  const token = randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      return { lockPath, token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' || attempt > 0) {
        return null;
      }
      if (tryReclaimStaleLockSync(lockPath, SIBLING_LOCK_STALE_MS, SIBLING_LOCK_HARD_STALE_MS)) {
        continue;
      }
      return null;
    }
  }
  return null;
}

async function tryAcquireSiblingLockAsync(
  realRoot: string,
  modelDir: string
): Promise<{ lockPath: string; token: string } | null> {
  const lockPath = join(modelDir, '.manifest.lock');
  await iterStoreAssertWithinRealRootAsync(realRoot, lockPath);
  const token = randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, token, ts: Date.now() }),
          'utf8'
        );
      } finally {
        await handle.close();
      }
      return { lockPath, token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST' || attempt > 0) {
        return null;
      }
      if (
        await tryReclaimStaleLockAsync(lockPath, SIBLING_LOCK_STALE_MS, SIBLING_LOCK_HARD_STALE_MS)
      ) {
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseSiblingLockSync(lock: { lockPath: string; token: string }): void {
  try {
    const st = lstatSync(lock.lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    const raw = readFileSync(lock.lockPath, 'utf8');
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed && parsed.token === lock.token) {
      unlinkSync(lock.lockPath);
    }
  } catch {
    // Lock already removed or unreadable
  }
}

async function releaseSiblingLockAsync(lock: { lockPath: string; token: string }): Promise<void> {
  try {
    const st = await lstat(lock.lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    const raw = await readFile(lock.lockPath, 'utf8');
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed && parsed.token === lock.token) {
      await unlink(lock.lockPath).catch(() => {});
    }
  } catch {
    // Lock already removed or unreadable
  }
}

export function enforceIterationStoreDiskQuotaSync(
  cfg: IterationStoreConfig,
  protect?: { protectModelKey?: string; protectIterationId?: string }
): { evictedMeshes: number; evictedIterations: number } {
  const nowMs = Date.now();
  let totalBytes = 0;
  const modelKeys: string[] = [];

  let rootEntries: Dirent[];
  try {
    rootEntries = readdirSync(cfg.realRoot, { withFileTypes: true });
  } catch {
    return { evictedMeshes: 0, evictedIterations: 0 };
  }

  for (const entry of rootEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
      continue;
    }
    modelKeys.push(entry.name);
    totalBytes += iterStoreMeasureDirBytes(cfg.realRoot, join(cfg.realRoot, entry.name), nowMs);
  }

  if (totalBytes <= cfg.maxTotalBytes) {
    return { evictedMeshes: 0, evictedIterations: 0 };
  }

  // Deterministic lock acquisition order prevents cross-process AB-BA deadlocks
  modelKeys.sort();

  const acquiredSiblingLocks: AcquiredSiblingLock[] = [];
  const models = new Map<string, QuotaLoadedModelState>();

  try {
    for (const mKey of modelKeys) {
      const modelDir = join(cfg.realRoot, mKey);
      if (mKey !== protect?.protectModelKey) {
        const siblingLock = tryAcquireSiblingLockSync(cfg.realRoot, modelDir);
        if (!siblingLock) {
          continue;
        }
        acquiredSiblingLocks.push({ modelDir, ...siblingLock });
      }
      const manifest = iterStoreReadManifestSync(cfg.realRoot, mKey);
      if (!manifest) continue;
      models.set(mKey, {
        modelKey: mKey,
        modelDir,
        itemsDir: join(modelDir, 'items'),
        manifest,
        dirty: false,
        emptyAfterQuota: false,
      });
    }

    const isProtected = (mKey: string, iterId: string): boolean =>
      Boolean(protect?.protectModelKey === mKey && protect?.protectIterationId === iterId);

    let evictedMeshes = 0;
    let evictedIterations = 0;

    // Phase 1: Evict oldest cached meshes first while preserving .scad bundles
    const meshCandidates: Array<{ state: QuotaLoadedModelState; meta: StoredIterationMeta }> = [];
    for (const state of models.values()) {
      for (const meta of state.manifest.iterations) {
        if (meta.hasCachedMesh && meta.meshFileName && !isProtected(state.modelKey, meta.id)) {
          meshCandidates.push({ state, meta });
        }
      }
    }
    meshCandidates.sort(
      (a, b) =>
        a.meta.timestamp - b.meta.timestamp ||
        a.meta.index - b.meta.index ||
        a.state.modelKey.localeCompare(b.state.modelKey) ||
        a.meta.id.localeCompare(b.meta.id)
    );

    for (const candidate of meshCandidates) {
      if (totalBytes <= cfg.maxTotalBytes) break;
      const { state, meta } = candidate;
      let freed = iterStoreUnlinkMeshFileSync(
        cfg.realRoot,
        cfg.meshSubdir,
        state.modelDir,
        meta.meshFileName
      );
      if (freed === 0 && meta.meshBytesDisk) {
        freed = meta.meshBytesDisk;
      }
      meta.hasCachedMesh = false;
      delete meta.meshFileName;
      meta.meshBytesDisk = 0;
      totalBytes = Math.max(0, totalBytes - freed);
      state.dirty = true;
      evictedMeshes++;
    }

    // Phase 2: Fallback eviction if bundles/snapshots still exceed maxTotalBytes
    if (totalBytes > cfg.maxTotalBytes) {
      const iterCandidates: Array<{ state: QuotaLoadedModelState; meta: StoredIterationMeta }> = [];
      for (const state of models.values()) {
        for (const meta of state.manifest.iterations) {
          if (!isProtected(state.modelKey, meta.id)) {
            iterCandidates.push({ state, meta });
          }
        }
      }
      iterCandidates.sort(
        (a, b) =>
          a.meta.timestamp - b.meta.timestamp ||
          a.meta.index - b.meta.index ||
          a.state.modelKey.localeCompare(b.state.modelKey) ||
          a.meta.id.localeCompare(b.meta.id)
      );

      for (const candidate of iterCandidates) {
        if (totalBytes <= cfg.maxTotalBytes) break;
        const { state, meta } = candidate;
        let freed = iterStoreUnlinkMeshFileSync(
          cfg.realRoot,
          cfg.meshSubdir,
          state.modelDir,
          meta.meshFileName
        );
        if (cfg.meshSubdir === 'cache') {
          // Git-backed .openscad_history: only evict untracked local per-iter snapshots;
          // never delete committed items/*.bundle.json or manifest entries.
          if (isValidIterationId(meta.id)) {
            freed += iterStoreSafeRemoveDir(cfg.realRoot, join(state.itemsDir, meta.id));
          }
          totalBytes = Math.max(0, totalBytes - freed);
          continue;
        }
        if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
          freed += iterStoreSafeUnlink(cfg.realRoot, join(state.itemsDir, meta.bundleFileName));
        }
        if (isValidIterationId(meta.id)) {
          freed += iterStoreSafeRemoveDir(cfg.realRoot, join(state.itemsDir, meta.id));
        }
        if (freed === 0) {
          freed = (meta.meshBytesDisk ?? 0) + (meta.bundleBytesDisk ?? 0);
        }
        const idx = state.manifest.iterations.indexOf(meta);
        if (idx !== -1) {
          state.manifest.iterations.splice(idx, 1);
        }
        totalBytes = Math.max(0, totalBytes - freed);
        state.dirty = true;
        evictedIterations++;
      }
    }

    // Phase 3: Last resort — evict protected entry's own mesh if it alone exceeds cap
    if (totalBytes > cfg.maxTotalBytes && protect?.protectModelKey && protect?.protectIterationId) {
      const protectedState = models.get(protect.protectModelKey);
      const protectedMeta = protectedState?.manifest.iterations.find(
        (it) => it.id === protect.protectIterationId
      );
      if (
        protectedState &&
        protectedMeta &&
        protectedMeta.hasCachedMesh &&
        protectedMeta.meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(protectedMeta.meshFileName)
      ) {
        const freed = iterStoreUnlinkMeshFileSync(
          cfg.realRoot,
          cfg.meshSubdir,
          protectedState.modelDir,
          protectedMeta.meshFileName
        );
        protectedMeta.hasCachedMesh = false;
        delete protectedMeta.meshFileName;
        protectedMeta.meshBytesDisk = 0;
        totalBytes = Math.max(0, totalBytes - (freed || 0));
        protectedState.dirty = true;
        evictedMeshes++;
      }
    }

    // Flush dirty manifests; only prune empty model dir when pins.json was verified empty (never on read error)
    for (const state of models.values()) {
      if (!state.dirty) continue;
      if (state.manifest.iterations.length === 0 && state.modelKey !== protect?.protectModelKey) {
        const pinsRes = iterStoreReadPinsSync(cfg.realRoot, state.modelKey);
        if (pinsRes.ok && pinsRes.pins.length === 0) {
          iterStoreSafeUnlink(cfg.realRoot, join(state.modelDir, 'manifest.json'));
          iterStoreSafeUnlink(cfg.realRoot, join(state.modelDir, 'pins.json'));
          iterStoreSafeRemoveDir(cfg.realRoot, join(state.modelDir, 'items'));
          if (cfg.meshSubdir !== 'items') {
            iterStoreSafeRemoveDir(cfg.realRoot, join(state.modelDir, cfg.meshSubdir));
          }
          iterStoreSafeRemoveDir(cfg.realRoot, join(state.modelDir, 'source'));
          state.emptyAfterQuota = true;
          continue;
        }
      }
      try {
        iterStoreWriteFileAtomic(
          cfg.realRoot,
          join(state.modelDir, 'manifest.json'),
          JSON.stringify(state.manifest, null, 2)
        );
      } catch {
        // Ignore flush failures
      }
    }

    return { evictedMeshes, evictedIterations };
  } finally {
    for (const lock of acquiredSiblingLocks) {
      releaseSiblingLockSync(lock);
    }
    for (const state of models.values()) {
      if (state.emptyAfterQuota) {
        try {
          rmdirSync(state.modelDir);
        } catch {
          // Directory non-empty or concurrently recreated
        }
      }
    }
  }
}

/**
 * Fully non-blocking async disk quota enforcer for hot MCP request paths.
 * Uses sorted modelKeys, dead-PID stale lock reclamation, periodic setImmediate yields,
 * and read-error-safe pin preservation.
 */
export async function enforceIterationStoreDiskQuotaAsync(
  cfg: IterationStoreConfig,
  protect?: { protectModelKey?: string; protectIterationId?: string }
): Promise<{ evictedMeshes: number; evictedIterations: number }> {
  const nowMs = Date.now();
  let totalBytes = 0;
  const modelKeys: string[] = [];

  let rootEntries: Dirent[];
  try {
    rootEntries = await readdir(cfg.realRoot, { withFileTypes: true });
  } catch {
    return { evictedMeshes: 0, evictedIterations: 0 };
  }

  for (const entry of rootEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
      continue;
    }
    modelKeys.push(entry.name);
    totalBytes += await iterStoreMeasureDirBytesAsync(
      cfg.realRoot,
      join(cfg.realRoot, entry.name),
      nowMs
    );
  }

  if (totalBytes <= cfg.maxTotalBytes) {
    return { evictedMeshes: 0, evictedIterations: 0 };
  }

  modelKeys.sort();

  const acquiredSiblingLocks: AcquiredSiblingLock[] = [];
  const models = new Map<string, QuotaLoadedModelState>();

  try {
    for (const mKey of modelKeys) {
      const modelDir = join(cfg.realRoot, mKey);
      if (mKey !== protect?.protectModelKey) {
        const siblingLock = await tryAcquireSiblingLockAsync(cfg.realRoot, modelDir);
        if (!siblingLock) {
          continue;
        }
        acquiredSiblingLocks.push({ modelDir, ...siblingLock });
      }
      const manifest = await iterStoreReadManifestAsync(cfg.realRoot, mKey);
      if (!manifest) continue;
      models.set(mKey, {
        modelKey: mKey,
        modelDir,
        itemsDir: join(modelDir, 'items'),
        manifest,
        dirty: false,
        emptyAfterQuota: false,
      });
    }

    const isProtected = (mKey: string, iterId: string): boolean =>
      Boolean(protect?.protectModelKey === mKey && protect?.protectIterationId === iterId);

    let evictedMeshes = 0;
    let evictedIterations = 0;

    // Phase 1: Evict oldest cached meshes first
    const meshCandidates: Array<{ state: QuotaLoadedModelState; meta: StoredIterationMeta }> = [];
    for (const state of models.values()) {
      for (const meta of state.manifest.iterations) {
        if (meta.hasCachedMesh && meta.meshFileName && !isProtected(state.modelKey, meta.id)) {
          meshCandidates.push({ state, meta });
        }
      }
    }
    meshCandidates.sort(
      (a, b) =>
        a.meta.timestamp - b.meta.timestamp ||
        a.meta.index - b.meta.index ||
        a.state.modelKey.localeCompare(b.state.modelKey) ||
        a.meta.id.localeCompare(b.meta.id)
    );

    for (const candidate of meshCandidates) {
      if (totalBytes <= cfg.maxTotalBytes) break;
      const { state, meta } = candidate;
      let freed = await iterStoreUnlinkMeshFileAsync(
        cfg.realRoot,
        cfg.meshSubdir,
        state.modelDir,
        meta.meshFileName
      );
      if (freed === 0 && meta.meshBytesDisk) {
        freed = meta.meshBytesDisk;
      }
      meta.hasCachedMesh = false;
      delete meta.meshFileName;
      meta.meshBytesDisk = 0;
      totalBytes = Math.max(0, totalBytes - freed);
      state.dirty = true;
      evictedMeshes++;
      if (evictedMeshes % 16 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    // Phase 2: Fallback whole-iteration eviction
    if (totalBytes > cfg.maxTotalBytes) {
      const iterCandidates: Array<{ state: QuotaLoadedModelState; meta: StoredIterationMeta }> = [];
      for (const state of models.values()) {
        for (const meta of state.manifest.iterations) {
          if (!isProtected(state.modelKey, meta.id)) {
            iterCandidates.push({ state, meta });
          }
        }
      }
      iterCandidates.sort(
        (a, b) =>
          a.meta.timestamp - b.meta.timestamp ||
          a.meta.index - b.meta.index ||
          a.state.modelKey.localeCompare(b.state.modelKey) ||
          a.meta.id.localeCompare(b.meta.id)
      );

      for (const candidate of iterCandidates) {
        if (totalBytes <= cfg.maxTotalBytes) break;
        const { state, meta } = candidate;
        let freed = await iterStoreUnlinkMeshFileAsync(
          cfg.realRoot,
          cfg.meshSubdir,
          state.modelDir,
          meta.meshFileName
        );
        if (cfg.meshSubdir === 'cache') {
          // Git-backed .openscad_history: only evict untracked local per-iter snapshots;
          // never delete committed items/*.bundle.json or manifest entries.
          if (isValidIterationId(meta.id)) {
            freed += await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(state.itemsDir, meta.id));
          }
          totalBytes = Math.max(0, totalBytes - freed);
          continue;
        }
        if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
          freed += await iterStoreSafeUnlinkAsync(
            cfg.realRoot,
            join(state.itemsDir, meta.bundleFileName)
          );
        }
        if (isValidIterationId(meta.id)) {
          freed += await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(state.itemsDir, meta.id));
        }
        if (freed === 0) {
          freed = (meta.meshBytesDisk ?? 0) + (meta.bundleBytesDisk ?? 0);
        }
        const idx = state.manifest.iterations.indexOf(meta);
        if (idx !== -1) {
          state.manifest.iterations.splice(idx, 1);
        }
        totalBytes = Math.max(0, totalBytes - freed);
        state.dirty = true;
        evictedIterations++;
        if (evictedIterations % 8 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    }

    // Phase 3: Last resort — evict protected entry's own mesh if it alone exceeds cap
    if (totalBytes > cfg.maxTotalBytes && protect?.protectModelKey && protect?.protectIterationId) {
      const protectedState = models.get(protect.protectModelKey);
      const protectedMeta = protectedState?.manifest.iterations.find(
        (it) => it.id === protect.protectIterationId
      );
      if (
        protectedState &&
        protectedMeta &&
        protectedMeta.hasCachedMesh &&
        protectedMeta.meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(protectedMeta.meshFileName)
      ) {
        const freed = await iterStoreUnlinkMeshFileAsync(
          cfg.realRoot,
          cfg.meshSubdir,
          protectedState.modelDir,
          protectedMeta.meshFileName
        );
        protectedMeta.hasCachedMesh = false;
        delete protectedMeta.meshFileName;
        protectedMeta.meshBytesDisk = 0;
        totalBytes = Math.max(0, totalBytes - (freed || 0));
        protectedState.dirty = true;
        evictedMeshes++;
      }
    }

    for (const state of models.values()) {
      if (!state.dirty) continue;
      if (state.manifest.iterations.length === 0 && state.modelKey !== protect?.protectModelKey) {
        const pinsRes = await iterStoreReadPinsAsync(cfg.realRoot, state.modelKey);
        if (pinsRes.ok && pinsRes.pins.length === 0) {
          await iterStoreSafeUnlinkAsync(cfg.realRoot, join(state.modelDir, 'manifest.json'));
          await iterStoreSafeUnlinkAsync(cfg.realRoot, join(state.modelDir, 'pins.json'));
          await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(state.modelDir, 'items'));
          if (cfg.meshSubdir !== 'items') {
            await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(state.modelDir, cfg.meshSubdir));
          }
          await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(state.modelDir, 'source'));
          state.emptyAfterQuota = true;
          continue;
        }
      }
      try {
        await iterStoreWriteFileAtomicAsync(
          cfg.realRoot,
          join(state.modelDir, 'manifest.json'),
          JSON.stringify(state.manifest, null, 2)
        );
      } catch {
        // Ignore flush failures
      }
    }

    return { evictedMeshes, evictedIterations };
  } finally {
    for (const lock of acquiredSiblingLocks) {
      await releaseSiblingLockAsync(lock);
    }
    for (const state of models.values()) {
      if (state.emptyAfterQuota) {
        await rmdir(state.modelDir).catch(() => {});
      }
    }
  }
}
