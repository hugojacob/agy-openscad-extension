// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  buildIterationParameterSnapshot,
  generateFallbackIterationDescription,
  normalizeIterationDescription,
  shouldDeduplicateConsecutiveIteration,
} from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  IterationSummary,
  ParameterValue,
  RenderBackend,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { SpatialPin } from '../shared/spatialPins.ts';
import { withAdvisoryFileLockAsync } from './atomicFs.ts';
import {
  computeModelKey,
  iterStoreAssertWithinRealRoot,
  iterStoreAssertWithinRealRootAsync,
  iterStoreGzipAsync,
  iterStoreIsRegularFile,
  iterStoreIsRegularFileAsync,
  iterStoreMetaToSummaryAsync,
  iterStoreMetaToSummarySync,
  iterStoreReadManifestAsync,
  iterStoreReadManifestSync,
  iterStoreReadPinsAsync,
  iterStoreReadPinsSync,
  iterStoreReadTextOrGzipAsync,
  iterStoreReadTextOrGzipSync,
  iterStoreResolveExistingMeshPathAsync,
  iterStoreResolveExistingMeshPathSync,
  iterStoreResolveExternalFilesAsync,
  iterStoreResolveExternalFilesSync,
  iterStoreSafeRemoveDir,
  iterStoreSafeRemoveDirAsync,
  iterStoreSafeUnlink,
  iterStoreSafeUnlinkAsync,
  iterStoreShortIdHash,
  iterStoreUnlinkMeshFileAsync,
  iterStoreUnlinkMeshFileSync,
  iterStoreWriteExternalFilesAsync,
  iterStoreWriteExternalFilesSync,
  iterStoreWriteFileAtomic,
  iterStoreWriteFileAtomicAsync,
  iterStoreWritePinsAsync,
  iterStoreWritePinsSync,
} from './iterationStoreFs.ts';
import {
  enforceIterationStoreDiskQuotaAsync,
  enforceIterationStoreDiskQuotaSync,
} from './iterationStoreQuota.ts';
import {
  iterStoreEnsureEntryInFiles,
  iterStorePinContentSignature,
  iterStoreSanitizeBounds,
  iterStoreSanitizeLogs,
  iterStoreSanitizeOverrides,
  iterStoreSanitizeTrigger,
  iterStoreSanitizeWorkspaceFiles,
  sanitizePersistedPins,
} from './iterationStoreSanitizers.ts';
import {
  ITERATION_SAFE_FILENAME_RE,
  isValidIterationId,
  type IterationStoreConfig,
  type LegacyParameterMigrationResult,
  type RecordIterationInput,
  type RecordIterationResult,
  type StoredIterationBundle,
  type StoredIterationMeta,
  type StoredModelManifest,
} from './iterationStoreTypes.ts';

function readBundleSourceCodeSync(
  realRoot: string,
  itemsDir: string,
  meta: StoredIterationMeta
): string | undefined {
  if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
    return undefined;
  }
  const bundlePath = join(itemsDir, meta.bundleFileName);
  if (!iterStoreIsRegularFile(realRoot, bundlePath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(iterStoreReadTextOrGzipSync(bundlePath)) as Record<string, unknown>;
    if (typeof parsed?.sourceCode === 'string') {
      return parsed.sourceCode;
    }
    const entryFile =
      typeof parsed?.entryFile === 'string' && parsed.entryFile.trim().length > 0
        ? parsed.entryFile
        : meta.entryFile;
    const hydrated = iterStoreResolveExternalFilesSync({
      realRoot,
      modelDir: dirname(itemsDir),
      itemsDir,
      iterationId: meta.id,
      entryFile,
      parsed,
      allowSourceFallback: true,
    });
    return hydrated.missingExternalFiles.length === 0 || hydrated.sourceCode.length > 0
      ? hydrated.sourceCode
      : undefined;
  } catch {
    return undefined;
  }
}

async function readBundleSourceCodeAsync(
  realRoot: string,
  itemsDir: string,
  meta: StoredIterationMeta
): Promise<string | undefined> {
  if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
    return undefined;
  }
  const bundlePath = join(itemsDir, meta.bundleFileName);
  if (!(await iterStoreIsRegularFileAsync(realRoot, bundlePath))) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await iterStoreReadTextOrGzipAsync(bundlePath)) as Record<
      string,
      unknown
    >;
    if (typeof parsed?.sourceCode === 'string') {
      return parsed.sourceCode;
    }
    const entryFile =
      typeof parsed?.entryFile === 'string' && parsed.entryFile.trim().length > 0
        ? parsed.entryFile
        : meta.entryFile;
    const hydrated = await iterStoreResolveExternalFilesAsync({
      realRoot,
      modelDir: dirname(itemsDir),
      itemsDir,
      iterationId: meta.id,
      entryFile,
      parsed,
      allowSourceFallback: true,
    });
    return hydrated.missingExternalFiles.length === 0 || hydrated.sourceCode.length > 0
      ? hydrated.sourceCode
      : undefined;
  } catch {
    return undefined;
  }
}

function peekTriggeringPinsSync(
  realRoot: string,
  modelKey: string,
  input: RecordIterationInput
): { triggeringPins: SpatialPin[]; signaturesToConsume: Map<string, string> } {
  if (input.status !== 'ok') {
    return { triggeringPins: [], signaturesToConsume: new Map() };
  }
  if (input.triggeringPins !== undefined) {
    return { triggeringPins: sanitizePersistedPins(input.triggeringPins), signaturesToConsume: new Map() };
  }
  const existing = iterStoreReadPinsSync(realRoot, modelKey);
  const active = existing.ok ? existing.pins.filter((pin) => !pin.priorTurn) : [];
  const signaturesToConsume = new Map<string, string>();
  for (const pin of active) {
    signaturesToConsume.set(pin.uid, iterStorePinContentSignature(pin));
  }
  return { triggeringPins: active, signaturesToConsume };
}

async function peekTriggeringPinsAsync(
  realRoot: string,
  modelKey: string,
  input: RecordIterationInput
): Promise<{ triggeringPins: SpatialPin[]; signaturesToConsume: Map<string, string> }> {
  if (input.status !== 'ok') {
    return { triggeringPins: [], signaturesToConsume: new Map() };
  }
  if (input.triggeringPins !== undefined) {
    return { triggeringPins: sanitizePersistedPins(input.triggeringPins), signaturesToConsume: new Map() };
  }
  const existing = await iterStoreReadPinsAsync(realRoot, modelKey);
  const active = existing.ok ? existing.pins.filter((pin) => !pin.priorTurn) : [];
  const signaturesToConsume = new Map<string, string>();
  for (const pin of active) {
    signaturesToConsume.set(pin.uid, iterStorePinContentSignature(pin));
  }
  return { triggeringPins: active, signaturesToConsume };
}

function markPinsConsumedSync(
  realRoot: string,
  modelKey: string,
  signaturesToConsume: ReadonlyMap<string, string>
): void {
  if (signaturesToConsume.size === 0) return;
  try {
    const current = iterStoreReadPinsSync(realRoot, modelKey);
    if (!current.ok) return;
    let changed = false;
    const transitioned = current.pins.map((pin) => {
      if (
        !pin.priorTurn &&
        signaturesToConsume.get(pin.uid) === iterStorePinContentSignature(pin)
      ) {
        changed = true;
        return { ...pin, priorTurn: true };
      }
      return pin;
    });
    if (changed) {
      iterStoreWritePinsSync(realRoot, modelKey, transitioned);
    }
  } catch {
    // Non-fatal; active pins remain archived in the iteration bundle
  }
}

async function markPinsConsumedAsync(
  realRoot: string,
  modelKey: string,
  signaturesToConsume: ReadonlyMap<string, string>
): Promise<void> {
  if (signaturesToConsume.size === 0) return;
  try {
    const current = await iterStoreReadPinsAsync(realRoot, modelKey);
    if (!current.ok) return;
    let changed = false;
    const transitioned = current.pins.map((pin) => {
      if (
        !pin.priorTurn &&
        signaturesToConsume.get(pin.uid) === iterStorePinContentSignature(pin)
      ) {
        changed = true;
        return { ...pin, priorTurn: true };
      }
      return pin;
    });
    if (changed) {
      await iterStoreWritePinsAsync(realRoot, modelKey, transitioned);
    }
  } catch {
    // Non-fatal; active pins remain archived in the iteration bundle
  }
}

async function buildSummariesAsync(
  cfg: IterationStoreConfig,
  modelDir: string,
  manifest: StoredModelManifest
): Promise<IterationSummary[]> {
  const out: IterationSummary[] = [];
  for (const meta of manifest.iterations) {
    out.push(await iterStoreMetaToSummaryAsync(cfg.realRoot, cfg.meshSubdir, modelDir, meta));
  }
  return out;
}

export function recordIterationSyncImpl(
  cfg: IterationStoreConfig,
  input: RecordIterationInput
): RecordIterationResult {
  const identity = computeModelKey({ filePath: input.filePath, displayName: input.displayName });
  const modelDir = iterStoreAssertWithinRealRoot(cfg.realRoot, join(cfg.realRoot, identity.modelKey));
  const itemsDir = iterStoreAssertWithinRealRoot(cfg.realRoot, join(modelDir, 'items'));
  const meshDir = iterStoreAssertWithinRealRoot(cfg.realRoot, join(modelDir, cfg.meshSubdir));

  let manifest = iterStoreReadManifestSync(cfg.realRoot, identity.modelKey);
  if (!manifest) {
    manifest = {
      schemaVersion: 1,
      modelKey: identity.modelKey,
      canonicalId: identity.canonicalId,
      displayName: identity.displayName,
      ...(identity.filePath ? { filePath: identity.filePath } : {}),
      isInline: identity.isInline,
      nextIndex: 1,
      updatedAt: 0,
      iterations: [],
    };
  }

  const normalizedErrorSummary =
    typeof input.errorSummary === 'string' && input.errorSummary.trim().length > 0
      ? input.errorSummary.trim().slice(0, 500)
      : undefined;
  const explicitDescription = normalizeIterationDescription(input.description);
  const latest =
    manifest.iterations.length > 0
      ? manifest.iterations[manifest.iterations.length - 1]
      : undefined;

  const baseDedup = shouldDeduplicateConsecutiveIteration(latest, {
    depsSha256: input.depsSha256,
    status: input.status,
  });
  const isDuplicate =
    baseDedup &&
    (input.status !== 'error' ||
      (latest?.errorSummary ?? '') === (normalizedErrorSummary ?? ''));

  if (isDuplicate && latest) {
    let evictedMeshes = 0;
    let evictedIterations = 0;

    const latestHasMeshOnDisk =
      latest.status === 'ok' &&
      latest.hasCachedMesh &&
      Boolean(latest.meshFileName) &&
      Boolean(
        iterStoreResolveExistingMeshPathSync(
          cfg.realRoot,
          cfg.meshSubdir,
          modelDir,
          latest.meshFileName!
        )
      );

    let manifestDirty = false;
    if (explicitDescription && !latest.description) {
      latest.description = explicitDescription;
      manifestDirty = true;
    }

    if (latest.status === 'ok' && !latestHasMeshOnDisk && typeof input.dataText === 'string') {
      const format: 'off' | 'svg' = input.format === 'svg' || input.mode === '2d' ? 'svg' : 'off';
      const meshFileName = `${latest.id}.${format}.gz`;
      const meshGz = gzipSync(Buffer.from(input.dataText, 'utf8'));
      iterStoreWriteFileAtomic(cfg.realRoot, join(meshDir, meshFileName), meshGz);
      latest.format = format;
      latest.mode = input.mode === '2d' ? '2d' : '3d';
      latest.hasCachedMesh = true;
      latest.meshFileName = meshFileName;
      latest.meshBytesDisk = meshGz.byteLength;
      if (typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)) {
        latest.triangleCount = Math.max(0, Math.floor(input.triangleCount));
      }
      const safeBounds = iterStoreSanitizeBounds(input.bounds);
      if (safeBounds) {
        latest.bounds = safeBounds;
      }
      manifestDirty = true;
    }

    if (manifestDirty) {
      manifest.updatedAt = cfg.allocateTimestamp(input.timestamp);
      iterStoreWriteFileAtomic(
        cfg.realRoot,
        join(modelDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
      const quota = enforceIterationStoreDiskQuotaSync(cfg, {
        protectModelKey: identity.modelKey,
        protectIterationId: latest.id,
      });
      evictedMeshes = quota.evictedMeshes;
      evictedIterations = quota.evictedIterations;
      manifest = iterStoreReadManifestSync(cfg.realRoot, identity.modelKey) ?? manifest;
    }

    const finalLatest = manifest.iterations.find((it) => it.id === latest.id) ?? latest;
    return {
      modelKey: identity.modelKey,
      isInline: identity.isInline,
      iteration: iterStoreMetaToSummarySync(cfg.realRoot, cfg.meshSubdir, modelDir, finalLatest),
      deduplicated: true,
      iterations: manifest.iterations.map((m) =>
        iterStoreMetaToSummarySync(cfg.realRoot, cfg.meshSubdir, modelDir, m)
      ),
      evictedMeshes,
      evictedIterations,
    };
  }

  const index = manifest.nextIndex++;
  const label = `v${index}`;
  const timestamp = cfg.allocateTimestamp(input.timestamp);
  const shortHex = iterStoreShortIdHash(identity.modelKey, index, input.depsSha256, timestamp);
  const id = `iter_${String(index).padStart(4, '0')}_${shortHex}`;
  const mode: '3d' | '2d' = input.mode === '2d' ? '2d' : '3d';
  const format: 'off' | 'svg' = input.format === 'svg' || mode === '2d' ? 'svg' : 'off';
  const backend: RenderBackend = input.backend === 'cgal' ? 'cgal' : 'manifold';
  const cleanTrigger = iterStoreSanitizeTrigger(input.trigger);
  const cleanOverrides = iterStoreSanitizeOverrides(input.overrides);
  const cleanLogs = iterStoreSanitizeLogs(input.logs);
  const cleanFiles = iterStoreSanitizeWorkspaceFiles(input.files);

  let resolvedDescription = explicitDescription;
  if (!resolvedDescription) {
    let prevSourceCode: string | undefined;
    for (let i = manifest.iterations.length - 1; i >= 0; i--) {
      if (manifest.iterations[i].status === 'ok') {
        prevSourceCode = readBundleSourceCodeSync(cfg.realRoot, itemsDir, manifest.iterations[i]);
        if (prevSourceCode !== undefined) break;
      }
    }
    if (prevSourceCode === undefined && latest) {
      prevSourceCode = readBundleSourceCodeSync(cfg.realRoot, itemsDir, latest);
    }
    resolvedDescription = generateFallbackIterationDescription({
      trigger: cleanTrigger,
      status: input.status,
      isInitial: manifest.iterations.length === 0,
      previousSourceCode: prevSourceCode,
      currentSourceCode: input.sourceCode ?? '',
      overrides: cleanOverrides,
      errorSummary: normalizedErrorSummary,
      displayName: identity.displayName,
    });
  }

  const resolvedParameters = Array.isArray(input.parameters)
    ? input.parameters
    : parseCustomizerParameters(input.sourceCode ?? '');
  const { parameterState } = buildIterationParameterSnapshot(resolvedParameters, cleanOverrides);
  const parameterCount = Object.keys(parameterState).length;
  const { triggeringPins, signaturesToConsume } = peekTriggeringPinsSync(
    cfg.realRoot,
    identity.modelKey,
    input
  );

  const entryFile = input.entryFile || 'main.scad';
  const effectiveExternalFiles = cfg.externalizeFiles
    ? iterStoreEnsureEntryInFiles(entryFile, input.sourceCode ?? '', cleanFiles)
    : [];
  let externalBytes = 0;

  if (cfg.externalizeFiles) {
    externalBytes = iterStoreWriteExternalFilesSync(
      cfg.realRoot,
      join(itemsDir, id),
      effectiveExternalFiles,
      true
    );
    if (input.status === 'ok') {
      iterStoreWriteExternalFilesSync(
        cfg.realRoot,
        join(modelDir, 'source'),
        effectiveExternalFiles,
        true
      );
    }
  }

  const bundle: StoredIterationBundle = cfg.externalizeFiles
    ? {
        schemaVersion: 2,
        id,
        entryFile,
        externalFilesDir: id,
        files: effectiveExternalFiles.map((f) => ({
          path: f.path,
          encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
          external: true as const,
        })),
        overrides: cleanOverrides,
        backend,
        parameters: resolvedParameters,
        parameterState,
        ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
        logs: cleanLogs,
        ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
        ...(resolvedDescription ? { description: resolvedDescription } : {}),
      }
    : {
        schemaVersion: 1,
        id,
        entryFile,
        sourceCode: input.sourceCode ?? '',
        files: cleanFiles,
        overrides: cleanOverrides,
        backend,
        parameters: resolvedParameters,
        parameterState,
        ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
        logs: cleanLogs,
        ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
        ...(resolvedDescription ? { description: resolvedDescription } : {}),
      };

  const bundleFileName = cfg.compressBundles ? `${id}.bundle.json.gz` : `${id}.bundle.json`;
  const bundleBytes = cfg.compressBundles
    ? gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'))
    : Buffer.from(JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  iterStoreWriteFileAtomic(cfg.realRoot, join(itemsDir, bundleFileName), bundleBytes);

  let hasCachedMesh = false;
  let meshFileName: string | undefined;
  let meshBytesDisk = 0;

  if (input.status === 'ok' && typeof input.dataText === 'string') {
    meshFileName = `${id}.${format}.gz`;
    const meshGz = gzipSync(Buffer.from(input.dataText, 'utf8'));
    iterStoreWriteFileAtomic(cfg.realRoot, join(meshDir, meshFileName), meshGz);
    hasCachedMesh = true;
    meshBytesDisk = meshGz.byteLength;
  }

  const safeBounds = iterStoreSanitizeBounds(input.bounds);
  const triangleCount =
    typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)
      ? Math.max(0, Math.floor(input.triangleCount))
      : undefined;

  const meta: StoredIterationMeta = {
    id,
    index,
    label,
    timestamp,
    trigger: cleanTrigger,
    status: input.status,
    mode,
    format,
    backend,
    depsSha256: input.depsSha256,
    displayName: identity.displayName,
    entryFile,
    ...(triangleCount !== undefined ? { triangleCount } : {}),
    ...(safeBounds ? { bounds: safeBounds } : {}),
    ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
    ...(resolvedDescription ? { description: resolvedDescription } : {}),
    parameterState,
    parameterCount,
    ...(triggeringPins.length > 0 ? { triggeringPinCount: triggeringPins.length } : {}),
    hasCachedMesh,
    ...(meshFileName ? { meshFileName } : {}),
    meshBytesDisk,
    bundleFileName,
    bundleBytesDisk: bundleBytes.byteLength + externalBytes,
  };

  manifest.displayName = identity.displayName;
  manifest.canonicalId = identity.canonicalId;
  manifest.isInline = identity.isInline;
  if (identity.filePath) {
    manifest.filePath = identity.filePath;
  }
  manifest.updatedAt = timestamp;
  manifest.iterations.push(meta);

  let evictedIterations = 0;
  while (manifest.iterations.length > cfg.maxIterationsPerModel) {
    const oldest = manifest.iterations.shift()!;
    iterStoreUnlinkMeshFileSync(cfg.realRoot, cfg.meshSubdir, modelDir, oldest.meshFileName);
    if (oldest.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(oldest.bundleFileName)) {
      iterStoreSafeUnlink(cfg.realRoot, join(itemsDir, oldest.bundleFileName));
    }
    if (isValidIterationId(oldest.id)) {
      iterStoreSafeRemoveDir(cfg.realRoot, join(itemsDir, oldest.id));
    }
    evictedIterations++;
  }

  iterStoreWriteFileAtomic(
    cfg.realRoot,
    join(modelDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2)
  );
  markPinsConsumedSync(cfg.realRoot, identity.modelKey, signaturesToConsume);

  const quota = enforceIterationStoreDiskQuotaSync(cfg, {
    protectModelKey: identity.modelKey,
    protectIterationId: id,
  });

  const refreshed = iterStoreReadManifestSync(cfg.realRoot, identity.modelKey) ?? manifest;
  const savedMeta = refreshed.iterations.find((it) => it.id === id) ?? meta;

  return {
    modelKey: identity.modelKey,
    isInline: identity.isInline,
    iteration: iterStoreMetaToSummarySync(cfg.realRoot, cfg.meshSubdir, modelDir, savedMeta),
    deduplicated: false,
    iterations: refreshed.iterations.map((m) =>
      iterStoreMetaToSummarySync(cfg.realRoot, cfg.meshSubdir, modelDir, m)
    ),
    evictedMeshes: quota.evictedMeshes,
    evictedIterations: evictedIterations + quota.evictedIterations,
  };
}

export async function recordIterationAsyncImpl(
  cfg: IterationStoreConfig,
  input: RecordIterationInput
): Promise<RecordIterationResult> {
  const identity = computeModelKey({ filePath: input.filePath, displayName: input.displayName });
  const modelDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(cfg.realRoot, identity.modelKey)
  );
  const itemsDir = await iterStoreAssertWithinRealRootAsync(cfg.realRoot, join(modelDir, 'items'));
  const meshDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(modelDir, cfg.meshSubdir)
  );
  const lockPath = join(modelDir, '.manifest.lock');
  await iterStoreAssertWithinRealRootAsync(cfg.realRoot, lockPath);

  return await withAdvisoryFileLockAsync(lockPath, async () => {
    let manifest = await iterStoreReadManifestAsync(cfg.realRoot, identity.modelKey);
    if (!manifest) {
      manifest = {
        schemaVersion: 1,
        modelKey: identity.modelKey,
        canonicalId: identity.canonicalId,
        displayName: identity.displayName,
        ...(identity.filePath ? { filePath: identity.filePath } : {}),
        isInline: identity.isInline,
        nextIndex: 1,
        updatedAt: 0,
        iterations: [],
      };
    }

    const normalizedErrorSummary =
      typeof input.errorSummary === 'string' && input.errorSummary.trim().length > 0
        ? input.errorSummary.trim().slice(0, 500)
        : undefined;
    const explicitDescription = normalizeIterationDescription(input.description);
    const latest =
      manifest.iterations.length > 0
        ? manifest.iterations[manifest.iterations.length - 1]
        : undefined;

    const baseDedup = shouldDeduplicateConsecutiveIteration(latest, {
      depsSha256: input.depsSha256,
      status: input.status,
    });
    const isDuplicate =
      baseDedup &&
      (input.status !== 'error' ||
        (latest?.errorSummary ?? '') === (normalizedErrorSummary ?? ''));

    if (isDuplicate && latest) {
      let evictedMeshes = 0;
      let evictedIterations = 0;

      const latestHasMeshOnDisk =
        latest.status === 'ok' &&
        latest.hasCachedMesh &&
        Boolean(latest.meshFileName) &&
        Boolean(
          await iterStoreResolveExistingMeshPathAsync(
            cfg.realRoot,
            cfg.meshSubdir,
            modelDir,
            latest.meshFileName!
          )
        );

      let manifestDirty = false;
      if (explicitDescription && !latest.description) {
        latest.description = explicitDescription;
        manifestDirty = true;
      }

      if (latest.status === 'ok' && !latestHasMeshOnDisk && typeof input.dataText === 'string') {
        const format: 'off' | 'svg' = input.format === 'svg' || input.mode === '2d' ? 'svg' : 'off';
        const meshFileName = `${latest.id}.${format}.gz`;
        const meshGz = await iterStoreGzipAsync(Buffer.from(input.dataText, 'utf8'));
        await iterStoreWriteFileAtomicAsync(cfg.realRoot, join(meshDir, meshFileName), meshGz);
        latest.format = format;
        latest.mode = input.mode === '2d' ? '2d' : '3d';
        latest.hasCachedMesh = true;
        latest.meshFileName = meshFileName;
        latest.meshBytesDisk = meshGz.byteLength;
        if (typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)) {
          latest.triangleCount = Math.max(0, Math.floor(input.triangleCount));
        }
        const safeBounds = iterStoreSanitizeBounds(input.bounds);
        if (safeBounds) {
          latest.bounds = safeBounds;
        }
        manifestDirty = true;
      }

      if (manifestDirty) {
        manifest.updatedAt = cfg.allocateTimestamp(input.timestamp);
        await iterStoreWriteFileAtomicAsync(
          cfg.realRoot,
          join(modelDir, 'manifest.json'),
          JSON.stringify(manifest, null, 2)
        );
        await new Promise<void>((r) => setImmediate(r));
        const quota = await enforceIterationStoreDiskQuotaAsync(cfg, {
          protectModelKey: identity.modelKey,
          protectIterationId: latest.id,
        });
        evictedMeshes = quota.evictedMeshes;
        evictedIterations = quota.evictedIterations;
        manifest = (await iterStoreReadManifestAsync(cfg.realRoot, identity.modelKey)) ?? manifest;
      }

      const finalLatest = manifest.iterations.find((it) => it.id === latest.id) ?? latest;
      return {
        modelKey: identity.modelKey,
        isInline: identity.isInline,
        iteration: await iterStoreMetaToSummaryAsync(
          cfg.realRoot,
          cfg.meshSubdir,
          modelDir,
          finalLatest
        ),
        deduplicated: true,
        iterations: await buildSummariesAsync(cfg, modelDir, manifest),
        evictedMeshes,
        evictedIterations,
      };
    }

    const index = manifest.nextIndex++;
    const label = `v${index}`;
    const timestamp = cfg.allocateTimestamp(input.timestamp);
    const shortHex = iterStoreShortIdHash(identity.modelKey, index, input.depsSha256, timestamp);
    const id = `iter_${String(index).padStart(4, '0')}_${shortHex}`;
    const mode: '3d' | '2d' = input.mode === '2d' ? '2d' : '3d';
    const format: 'off' | 'svg' = input.format === 'svg' || mode === '2d' ? 'svg' : 'off';
    const backend: RenderBackend = input.backend === 'cgal' ? 'cgal' : 'manifold';
    const cleanTrigger = iterStoreSanitizeTrigger(input.trigger);
    const cleanOverrides = iterStoreSanitizeOverrides(input.overrides);
    const cleanLogs = iterStoreSanitizeLogs(input.logs);
    const cleanFiles = iterStoreSanitizeWorkspaceFiles(input.files);

    let resolvedDescription = explicitDescription;
    if (!resolvedDescription) {
      let prevSourceCode: string | undefined;
      for (let i = manifest.iterations.length - 1; i >= 0; i--) {
        if (manifest.iterations[i].status === 'ok') {
          prevSourceCode = await readBundleSourceCodeAsync(
            cfg.realRoot,
            itemsDir,
            manifest.iterations[i]
          );
          if (prevSourceCode !== undefined) break;
        }
      }
      if (prevSourceCode === undefined && latest) {
        prevSourceCode = await readBundleSourceCodeAsync(cfg.realRoot, itemsDir, latest);
      }
      resolvedDescription = generateFallbackIterationDescription({
        trigger: cleanTrigger,
        status: input.status,
        isInitial: manifest.iterations.length === 0,
        previousSourceCode: prevSourceCode,
        currentSourceCode: input.sourceCode ?? '',
        overrides: cleanOverrides,
        errorSummary: normalizedErrorSummary,
        displayName: identity.displayName,
      });
    }

    const resolvedParameters = Array.isArray(input.parameters)
      ? input.parameters
      : parseCustomizerParameters(input.sourceCode ?? '');
    const { parameterState } = buildIterationParameterSnapshot(resolvedParameters, cleanOverrides);
    const parameterCount = Object.keys(parameterState).length;
    const { triggeringPins, signaturesToConsume } = await peekTriggeringPinsAsync(
      cfg.realRoot,
      identity.modelKey,
      input
    );

    const entryFile = input.entryFile || 'main.scad';
    const effectiveExternalFiles = cfg.externalizeFiles
      ? iterStoreEnsureEntryInFiles(entryFile, input.sourceCode ?? '', cleanFiles)
      : [];
    let externalBytes = 0;

    if (cfg.externalizeFiles) {
      externalBytes = await iterStoreWriteExternalFilesAsync(
        cfg.realRoot,
        join(itemsDir, id),
        effectiveExternalFiles,
        true
      );
      if (input.status === 'ok') {
        await iterStoreWriteExternalFilesAsync(
          cfg.realRoot,
          join(modelDir, 'source'),
          effectiveExternalFiles,
          true
        );
      }
    }

    const bundle: StoredIterationBundle = cfg.externalizeFiles
      ? {
          schemaVersion: 2,
          id,
          entryFile,
          externalFilesDir: id,
          files: effectiveExternalFiles.map((f) => ({
            path: f.path,
            encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
            external: true as const,
          })),
          overrides: cleanOverrides,
          backend,
          parameters: resolvedParameters,
          parameterState,
          ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
          logs: cleanLogs,
          ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
          ...(resolvedDescription ? { description: resolvedDescription } : {}),
        }
      : {
          schemaVersion: 1,
          id,
          entryFile,
          sourceCode: input.sourceCode ?? '',
          files: cleanFiles,
          overrides: cleanOverrides,
          backend,
          parameters: resolvedParameters,
          parameterState,
          ...(triggeringPins.length > 0 ? { triggeringPins } : {}),
          logs: cleanLogs,
          ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
          ...(resolvedDescription ? { description: resolvedDescription } : {}),
        };

    const bundleFileName = cfg.compressBundles ? `${id}.bundle.json.gz` : `${id}.bundle.json`;
    const bundleBytes = cfg.compressBundles
      ? await iterStoreGzipAsync(Buffer.from(JSON.stringify(bundle), 'utf8'))
      : Buffer.from(JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    await iterStoreWriteFileAtomicAsync(cfg.realRoot, join(itemsDir, bundleFileName), bundleBytes);

    let hasCachedMesh = false;
    let meshFileName: string | undefined;
    let meshBytesDisk = 0;

    if (input.status === 'ok' && typeof input.dataText === 'string') {
      meshFileName = `${id}.${format}.gz`;
      const meshGz = await iterStoreGzipAsync(Buffer.from(input.dataText, 'utf8'));
      await iterStoreWriteFileAtomicAsync(cfg.realRoot, join(meshDir, meshFileName), meshGz);
      hasCachedMesh = true;
      meshBytesDisk = meshGz.byteLength;
    }

    const safeBounds = iterStoreSanitizeBounds(input.bounds);
    const triangleCount =
      typeof input.triangleCount === 'number' && Number.isFinite(input.triangleCount)
        ? Math.max(0, Math.floor(input.triangleCount))
        : undefined;

    const meta: StoredIterationMeta = {
      id,
      index,
      label,
      timestamp,
      trigger: cleanTrigger,
      status: input.status,
      mode,
      format,
      backend,
      depsSha256: input.depsSha256,
      displayName: identity.displayName,
      entryFile,
      ...(triangleCount !== undefined ? { triangleCount } : {}),
      ...(safeBounds ? { bounds: safeBounds } : {}),
      ...(normalizedErrorSummary ? { errorSummary: normalizedErrorSummary } : {}),
      ...(resolvedDescription ? { description: resolvedDescription } : {}),
      parameterState,
      parameterCount,
      ...(triggeringPins.length > 0 ? { triggeringPinCount: triggeringPins.length } : {}),
      hasCachedMesh,
      ...(meshFileName ? { meshFileName } : {}),
      meshBytesDisk,
      bundleFileName,
      bundleBytesDisk: bundleBytes.byteLength + externalBytes,
    };

    manifest.displayName = identity.displayName;
    manifest.canonicalId = identity.canonicalId;
    manifest.isInline = identity.isInline;
    if (identity.filePath) {
      manifest.filePath = identity.filePath;
    }
    manifest.updatedAt = timestamp;
    manifest.iterations.push(meta);

    let evictedIterations = 0;
    while (manifest.iterations.length > cfg.maxIterationsPerModel) {
      const oldest = manifest.iterations.shift()!;
      await iterStoreUnlinkMeshFileAsync(cfg.realRoot, cfg.meshSubdir, modelDir, oldest.meshFileName);
      if (oldest.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(oldest.bundleFileName)) {
        await iterStoreSafeUnlinkAsync(cfg.realRoot, join(itemsDir, oldest.bundleFileName));
      }
      if (isValidIterationId(oldest.id)) {
        await iterStoreSafeRemoveDirAsync(cfg.realRoot, join(itemsDir, oldest.id));
      }
      evictedIterations++;
    }

    await iterStoreWriteFileAtomicAsync(
      cfg.realRoot,
      join(modelDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2)
    );
    await markPinsConsumedAsync(cfg.realRoot, identity.modelKey, signaturesToConsume);
    await new Promise<void>((r) => setImmediate(r));

    const quota = await enforceIterationStoreDiskQuotaAsync(cfg, {
      protectModelKey: identity.modelKey,
      protectIterationId: id,
    });

    const refreshed = (await iterStoreReadManifestAsync(cfg.realRoot, identity.modelKey)) ?? manifest;
    const savedMeta = refreshed.iterations.find((it) => it.id === id) ?? meta;

    return {
      modelKey: identity.modelKey,
      isInline: identity.isInline,
      iteration: await iterStoreMetaToSummaryAsync(
        cfg.realRoot,
        cfg.meshSubdir,
        modelDir,
        savedMeta
      ),
      deduplicated: false,
      iterations: await buildSummariesAsync(cfg, modelDir, refreshed),
      evictedMeshes: quota.evictedMeshes,
      evictedIterations: evictedIterations + quota.evictedIterations,
    };
  });
}

export function cacheIterationMeshSyncImpl(
  cfg: IterationStoreConfig,
  modelKey: string,
  iterationId: string,
  mesh: {
    mode?: '3d' | '2d';
    format?: 'off' | 'svg';
    dataText: string;
    triangleCount?: number;
    bounds?: BoundingBox;
  }
): boolean {
  const modelDir = iterStoreAssertWithinRealRoot(cfg.realRoot, join(cfg.realRoot, modelKey));
  const meshDir = iterStoreAssertWithinRealRoot(cfg.realRoot, join(modelDir, cfg.meshSubdir));
  const manifest = iterStoreReadManifestSync(cfg.realRoot, modelKey);
  if (!manifest) return false;
  const meta = manifest.iterations.find((it) => it.id === iterationId);
  if (!meta || meta.status !== 'ok') return false;

  const mode: '3d' | '2d' = mesh.mode === '2d' ? '2d' : mesh.mode === '3d' ? '3d' : meta.mode;
  const format: 'off' | 'svg' =
    mesh.format === 'svg' || mode === '2d' ? 'svg' : mesh.format === 'off' ? 'off' : meta.format;
  const meshFileName = `${meta.id}.${format}.gz`;
  const meshGz = gzipSync(Buffer.from(mesh.dataText, 'utf8'));

  if (
    meta.meshFileName &&
    meta.meshFileName !== meshFileName &&
    ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
  ) {
    iterStoreUnlinkMeshFileSync(cfg.realRoot, cfg.meshSubdir, modelDir, meta.meshFileName);
  }

  iterStoreWriteFileAtomic(cfg.realRoot, join(meshDir, meshFileName), meshGz);

  const semanticUnchanged =
    cfg.meshSubdir === 'cache' &&
    meta.mode === mode &&
    meta.format === format &&
    meta.hasCachedMesh === true &&
    meta.meshFileName === meshFileName;

  if (!semanticUnchanged) {
    meta.mode = mode;
    meta.format = format;
    meta.hasCachedMesh = true;
    meta.meshFileName = meshFileName;
    meta.meshBytesDisk = meshGz.byteLength;
    if (typeof mesh.triangleCount === 'number' && Number.isFinite(mesh.triangleCount)) {
      meta.triangleCount = Math.max(0, Math.floor(mesh.triangleCount));
    }
    const safeBounds = iterStoreSanitizeBounds(mesh.bounds);
    if (safeBounds) {
      meta.bounds = safeBounds;
    }
    manifest.updatedAt = cfg.allocateTimestamp();
    iterStoreWriteFileAtomic(
      cfg.realRoot,
      join(modelDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2)
    );
  }

  enforceIterationStoreDiskQuotaSync(cfg, {
    protectModelKey: modelKey,
    protectIterationId: iterationId,
  });
  return true;
}

export async function cacheIterationMeshAsyncImpl(
  cfg: IterationStoreConfig,
  modelKey: string,
  iterationId: string,
  mesh: {
    mode?: '3d' | '2d';
    format?: 'off' | 'svg';
    dataText: string;
    triangleCount?: number;
    bounds?: BoundingBox;
  }
): Promise<boolean> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(cfg.realRoot, modelKey)
  );
  const meshDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(modelDir, cfg.meshSubdir)
  );
  const lockPath = join(modelDir, '.manifest.lock');
  await iterStoreAssertWithinRealRootAsync(cfg.realRoot, lockPath);

  const meshGz = await iterStoreGzipAsync(Buffer.from(mesh.dataText, 'utf8'));

  return await withAdvisoryFileLockAsync(lockPath, async () => {
    const manifest = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
    if (!manifest) return false;
    const meta = manifest.iterations.find((it) => it.id === iterationId);
    if (!meta || meta.status !== 'ok') return false;

    const mode: '3d' | '2d' = mesh.mode === '2d' ? '2d' : mesh.mode === '3d' ? '3d' : meta.mode;
    const format: 'off' | 'svg' =
      mesh.format === 'svg' || mode === '2d'
        ? 'svg'
        : mesh.format === 'off'
          ? 'off'
          : meta.format;
    const meshFileName = `${meta.id}.${format}.gz`;

    if (
      meta.meshFileName &&
      meta.meshFileName !== meshFileName &&
      ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
    ) {
      await iterStoreUnlinkMeshFileAsync(cfg.realRoot, cfg.meshSubdir, modelDir, meta.meshFileName);
    }

    await iterStoreWriteFileAtomicAsync(cfg.realRoot, join(meshDir, meshFileName), meshGz);

    const semanticUnchanged =
      cfg.meshSubdir === 'cache' &&
      meta.mode === mode &&
      meta.format === format &&
      meta.hasCachedMesh === true &&
      meta.meshFileName === meshFileName;

    if (!semanticUnchanged) {
      meta.mode = mode;
      meta.format = format;
      meta.hasCachedMesh = true;
      meta.meshFileName = meshFileName;
      meta.meshBytesDisk = meshGz.byteLength;
      if (typeof mesh.triangleCount === 'number' && Number.isFinite(mesh.triangleCount)) {
        meta.triangleCount = Math.max(0, Math.floor(mesh.triangleCount));
      }
      const safeBounds = iterStoreSanitizeBounds(mesh.bounds);
      if (safeBounds) {
        meta.bounds = safeBounds;
      }
      manifest.updatedAt = cfg.allocateTimestamp();
      await iterStoreWriteFileAtomicAsync(
        cfg.realRoot,
        join(modelDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
    }

    await enforceIterationStoreDiskQuotaAsync(cfg, {
      protectModelKey: modelKey,
      protectIterationId: iterationId,
    });
    return true;
  });
}

export async function migrateLegacyParameterMetadataImpl(
  cfg: IterationStoreConfig,
  modelKey: string
): Promise<LegacyParameterMigrationResult> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(cfg.realRoot, modelKey)
  );
  const initialManifest = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
  if (!initialManifest) {
    return { migratedCount: 0, missingCount: 0, totalCount: 0, iterations: [] };
  }

  const itemsDir = join(modelDir, 'items');
  const updates = new Map<
    string,
    | { recovered: true; parameterState: Record<string, ParameterValue>; parameterCount: number }
    | { recovered: false }
  >();

  for (const meta of initialManifest.iterations) {
    if (meta.parameterState !== undefined || meta.parameterMetadataMissing) {
      continue;
    }

    await new Promise<void>((r) => setImmediate(r));

    let recovered = false;
    if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
      const bundlePath = join(itemsDir, meta.bundleFileName);
      if (await iterStoreIsRegularFileAsync(cfg.realRoot, bundlePath)) {
        try {
          const rawJson = await iterStoreReadTextOrGzipAsync(bundlePath);
          const parsed = JSON.parse(rawJson) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const entryFile =
              typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
                ? parsed.entryFile
                : meta.entryFile;
            const sourceCode =
              typeof parsed.sourceCode === 'string'
                ? parsed.sourceCode
                : (
                    await iterStoreResolveExternalFilesAsync({
                      realRoot: cfg.realRoot,
                      modelDir,
                      itemsDir,
                      iterationId: meta.id,
                      entryFile,
                      parsed,
                      allowSourceFallback: true,
                    })
                  ).sourceCode;
            const rawOverrides = iterStoreSanitizeOverrides(parsed.overrides);
            const rawParams = Array.isArray(parsed.parameters)
              ? (parsed.parameters as CustomizerParameter[])
              : undefined;
            const rawParamState =
              parsed.parameterState &&
              typeof parsed.parameterState === 'object' &&
              !Array.isArray(parsed.parameterState)
                ? iterStoreSanitizeOverrides(parsed.parameterState)
                : undefined;

            const hasRecoverableContent = Boolean(
              rawParamState ||
                rawParams !== undefined ||
                sourceCode.trim().length > 0 ||
                Object.keys(rawOverrides).length > 0
            );

            if (hasRecoverableContent) {
              const resolvedParams =
                rawParams && rawParams.length > 0
                  ? rawParams
                  : sourceCode.trim().length > 0
                    ? parseCustomizerParameters(sourceCode)
                    : (rawParams ?? []);
              const parameterState =
                rawParamState ??
                buildIterationParameterSnapshot(resolvedParams, rawOverrides).parameterState;
              updates.set(meta.id, {
                recovered: true,
                parameterState,
                parameterCount: Object.keys(parameterState).length,
              });
              recovered = true;
            }
          }
        } catch {
          // Corrupt/unreadable bundle -> mark metadata missing below
        }
      }
    }

    if (!recovered) {
      updates.set(meta.id, { recovered: false });
    }
  }

  if (updates.size === 0) {
    const latest = (await iterStoreReadManifestAsync(cfg.realRoot, modelKey)) ?? initialManifest;
    return {
      migratedCount: 0,
      missingCount: 0,
      totalCount: latest.iterations.length,
      iterations: await buildSummariesAsync(cfg, modelDir, latest),
    };
  }

  const lockPath = join(modelDir, '.manifest.lock');
  await iterStoreAssertWithinRealRootAsync(cfg.realRoot, lockPath);

  return await withAdvisoryFileLockAsync(lockPath, async () => {
    const manifest = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
    if (!manifest) {
      return { migratedCount: 0, missingCount: 0, totalCount: 0, iterations: [] };
    }
    let migratedCount = 0;
    let missingCount = 0;
    let dirty = false;

    for (const meta of manifest.iterations) {
      if (meta.parameterState !== undefined || meta.parameterMetadataMissing) {
        continue;
      }
      const upd = updates.get(meta.id);
      if (!upd) continue;
      if (upd.recovered) {
        meta.parameterState = upd.parameterState;
        meta.parameterCount = upd.parameterCount;
        delete meta.parameterMetadataMissing;
        migratedCount++;
        dirty = true;
      } else {
        meta.parameterMetadataMissing = true;
        missingCount++;
        dirty = true;
      }
    }

    if (dirty) {
      try {
        await iterStoreWriteFileAtomicAsync(
          cfg.realRoot,
          join(modelDir, 'manifest.json'),
          JSON.stringify(manifest, null, 2)
        );
      } catch {
        // Non-fatal if storage directory is read-only
      }
    }

    return {
      migratedCount,
      missingCount,
      totalCount: manifest.iterations.length,
      iterations: await buildSummariesAsync(cfg, modelDir, manifest),
    };
  });
}

export async function migrateModelFromLegacyStoreImpl(
  targetCfg: IterationStoreConfig,
  legacyCfg: IterationStoreConfig,
  modelKey: string
): Promise<boolean> {
  if (legacyCfg.realRoot === targetCfg.realRoot) {
    return false;
  }
  if (await iterStoreReadManifestAsync(targetCfg.realRoot, modelKey)) {
    return false;
  }

  const targetModelDir = await iterStoreAssertWithinRealRootAsync(
    targetCfg.realRoot,
    join(targetCfg.realRoot, modelKey)
  );
  const lockPath = join(targetModelDir, '.manifest.lock');
  await iterStoreAssertWithinRealRootAsync(targetCfg.realRoot, lockPath);

  return await withAdvisoryFileLockAsync(lockPath, async () => {
    if (await iterStoreReadManifestAsync(targetCfg.realRoot, modelKey)) {
      return false;
    }
    const legacyManifest = await iterStoreReadManifestAsync(legacyCfg.realRoot, modelKey);
    if (!legacyManifest) {
      return false;
    }

    const targetItemsDir = await iterStoreAssertWithinRealRootAsync(
      targetCfg.realRoot,
      join(targetModelDir, 'items')
    );
    const targetMeshDir = await iterStoreAssertWithinRealRootAsync(
      targetCfg.realRoot,
      join(targetModelDir, targetCfg.meshSubdir)
    );
    const legacyModelDir = await iterStoreAssertWithinRealRootAsync(
      legacyCfg.realRoot,
      join(legacyCfg.realRoot, modelKey)
    );
    const legacyItemsDir = await iterStoreAssertWithinRealRootAsync(
      legacyCfg.realRoot,
      join(legacyModelDir, 'items')
    );

    const migratedIterations: StoredIterationMeta[] = [];
    let latestOkFiles: WorkspaceFilePayload[] | null = null;

    for (const meta of legacyManifest.iterations) {
      await new Promise<void>((r) => setImmediate(r));
      const cloned: StoredIterationMeta = { ...meta };

      if (meta.bundleFileName && ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
        const legacyBundlePath = join(legacyItemsDir, meta.bundleFileName);
        if (await iterStoreIsRegularFileAsync(legacyCfg.realRoot, legacyBundlePath)) {
          try {
            const rawJson = await iterStoreReadTextOrGzipAsync(legacyBundlePath);
            const parsed = JSON.parse(rawJson) as Record<string, unknown>;
            const targetBundleName = targetCfg.compressBundles
              ? `${meta.id}.bundle.json.gz`
              : `${meta.id}.bundle.json`;

            let outPayload: Record<string, unknown> = parsed;
            let externalBytes = 0;

            if (
              targetCfg.externalizeFiles &&
              parsed &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed)
            ) {
              const entryFile =
                typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
                  ? parsed.entryFile
                  : meta.entryFile;
              const legacySource = typeof parsed.sourceCode === 'string' ? parsed.sourceCode : '';
              const legacyFiles = iterStoreSanitizeWorkspaceFiles(parsed.files);
              const effectiveFiles = iterStoreEnsureEntryInFiles(
                entryFile,
                legacySource,
                legacyFiles
              );
              externalBytes = await iterStoreWriteExternalFilesAsync(
                targetCfg.realRoot,
                join(targetItemsDir, meta.id),
                effectiveFiles,
                true
              );
              if (meta.status === 'ok') {
                latestOkFiles = effectiveFiles;
              }
              const { sourceCode: _omittedSource, ...restMeta } = parsed;
              outPayload = {
                ...restMeta,
                schemaVersion: 2,
                entryFile,
                externalFilesDir: meta.id,
                files: effectiveFiles.map((f) => ({
                  path: f.path,
                  encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
                  external: true as const,
                })),
              };
            }

            const targetBytes = targetCfg.compressBundles
              ? await iterStoreGzipAsync(Buffer.from(JSON.stringify(outPayload), 'utf8'))
              : Buffer.from(JSON.stringify(outPayload, null, 2) + '\n', 'utf8');
            await iterStoreWriteFileAtomicAsync(
              targetCfg.realRoot,
              join(targetItemsDir, targetBundleName),
              targetBytes
            );
            cloned.bundleFileName = targetBundleName;
            cloned.bundleBytesDisk = targetBytes.byteLength + externalBytes;
          } catch {
            // Skip unreadable legacy bundle cleanly
          }
        }
      }

      if (
        meta.hasCachedMesh &&
        meta.meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
      ) {
        const legacyMeshPath = await iterStoreResolveExistingMeshPathAsync(
          legacyCfg.realRoot,
          legacyCfg.meshSubdir,
          legacyModelDir,
          meta.meshFileName
        );
        if (legacyMeshPath) {
          try {
            const meshBuf = await readFile(legacyMeshPath);
            await iterStoreWriteFileAtomicAsync(
              targetCfg.realRoot,
              join(targetMeshDir, meta.meshFileName),
              meshBuf
            );
            cloned.hasCachedMesh = true;
            cloned.meshBytesDisk = meshBuf.byteLength;
          } catch {
            cloned.hasCachedMesh = false;
            delete cloned.meshFileName;
            cloned.meshBytesDisk = 0;
          }
        } else {
          cloned.hasCachedMesh = false;
          delete cloned.meshFileName;
          cloned.meshBytesDisk = 0;
        }
      }

      migratedIterations.push(cloned);
    }

    if (targetCfg.externalizeFiles && latestOkFiles) {
      await iterStoreWriteExternalFilesAsync(
        targetCfg.realRoot,
        join(targetModelDir, 'source'),
        latestOkFiles,
        true
      );
    }

    const nextManifest: StoredModelManifest = {
      ...legacyManifest,
      iterations: migratedIterations,
    };
    await iterStoreWriteFileAtomicAsync(
      targetCfg.realRoot,
      join(targetModelDir, 'manifest.json'),
      JSON.stringify(nextManifest, null, 2)
    );

    const legacyPins = await iterStoreReadPinsAsync(legacyCfg.realRoot, modelKey);
    if (legacyPins.ok && legacyPins.pins.length > 0) {
      await iterStoreWritePinsAsync(targetCfg.realRoot, modelKey, legacyPins.pins);
    }
    return true;
  });
}
