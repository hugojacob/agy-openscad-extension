// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { buildIterationParameterSnapshot } from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  CustomizerParameter,
  IterationSummary,
  ParameterValue,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { SpatialPin } from '../shared/spatialPins.ts';
import { withAdvisoryFileLockAsync } from './atomicFs.ts';
import {
  iterStoreAssertWithinRealRootAsync,
  iterStoreGzipAsync,
  iterStoreIsRegularFileAsync,
  iterStoreMetaToSummaryAsync,
  iterStoreReadManifestAsync,
  iterStoreReadManifestHeaderAsync,
  iterStoreReadMigrationMarkerAsync,
  iterStoreReadPinsAsync,
  iterStoreReadTextOrGzipAsync,
  iterStoreResolveExistingMeshPathAsync,
  iterStoreResolveExternalFilesAsync,
  iterStoreSafeUnlinkAsync,
  iterStoreWriteExternalFilesAsync,
  iterStoreWriteFileAtomicAsync,
  iterStoreWriteMigrationMarkerAsync,
  iterStoreWritePinsAsync,
} from './iterationStoreFs.ts';
import {
  iterStoreEnsureEntryInFiles,
  iterStoreIsMarkerClearedFor,
  iterStoreNormalizeExternalRelPath,
  iterStorePinContentSignature,
  iterStoreSanitizeOverrides,
  iterStoreSanitizeWorkspaceFiles,
  sanitizePersistedPins,
} from './iterationStoreSanitizers.ts';
import {
  ITERATION_SAFE_FILENAME_RE,
  isValidIterationId,
  isValidModelKey,
  type ExternalIterationFileRef,
  type HistoryStoreConversionResult,
  type IterationStoreConfig,
  type LegacyParameterMigrationResult,
  type MigratedIterationSnapshot,
  type ResolvedModelIdentity,
  type StoredIterationMeta,
  type StoredModelManifest,
} from './iterationStoreTypes.ts';

export type IterMigGitHydrateFn = (
  modelKey: string,
  iterationId: string,
  missingFiles: readonly ExternalIterationFileRef[]
) => Promise<WorkspaceFilePayload[]>;

export interface IterMigRelocatedCandidate {
  oldModelKey: string;
  manifest: StoredModelManifest;
  reason: 'workspace_rel_path' | 'same_inode' | 'case_path' | 'unique_orphaned_name';
}

function iterMigFindLatestOkId(iterations: readonly StoredIterationMeta[]): string | undefined {
  for (let i = iterations.length - 1; i >= 0; i--) {
    if (iterations[i].status === 'ok') {
      return iterations[i].id;
    }
  }
  return undefined;
}

async function iterMigBuildSummariesAsync(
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

function iterMigComputeWorkspaceRelPath(
  workspaceRoot: string | undefined,
  filePath: string | undefined
): string | undefined {
  if (!workspaceRoot || !filePath) return undefined;
  const rel = relative(resolve(workspaceRoot), resolve(filePath)).replace(/\\/g, '/');
  return iterStoreNormalizeExternalRelPath(rel) ?? undefined;
}

function iterMigExtractParamsFromParsed(
  parsed: Record<string, unknown>,
  sourceCode: string
): {
  recovered: boolean;
  parameters: CustomizerParameter[];
  parameterState?: Record<string, ParameterValue>;
  parameterCount?: number;
} {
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

  const hasRecoverable = Boolean(
    rawParamState ||
      rawParams !== undefined ||
      sourceCode.trim().length > 0 ||
      Object.keys(rawOverrides).length > 0
  );
  if (!hasRecoverable) {
    return { recovered: false, parameters: [] };
  }
  const resolvedParams =
    rawParams && rawParams.length > 0
      ? rawParams
      : sourceCode.trim().length > 0
        ? parseCustomizerParameters(sourceCode)
        : (rawParams ?? []);
  const parameterState =
    rawParamState ?? buildIterationParameterSnapshot(resolvedParams, rawOverrides).parameterState;
  return {
    recovered: true,
    parameters: resolvedParams,
    parameterState,
    parameterCount: Object.keys(parameterState).length,
  };
}

function iterMigMergePins(
  primaryPins: readonly SpatialPin[],
  secondaryPins: readonly SpatialPin[],
  idRemap?: ReadonlyMap<string, string>
): SpatialPin[] {
  const remapPin = (pin: SpatialPin): SpatialPin => {
    if (!idRemap || !pin.iterationId) return { ...pin };
    const mapped = idRemap.get(pin.iterationId);
    return mapped ? { ...pin, iterationId: mapped } : { ...pin };
  };
  const combined = [...primaryPins.map((p) => ({ ...p })), ...secondaryPins.map(remapPin)];
  // Prefer active (!priorTurn) pins before priorTurn pins, then preserve arrival order
  combined.sort((a, b) => Number(Boolean(a.priorTurn)) - Number(Boolean(b.priorTurn)));
  const seenUid = new Set<string>();
  const seenSig = new Set<string>();
  const deduped: SpatialPin[] = [];
  for (const pin of combined) {
    const sig = iterStorePinContentSignature(pin);
    if (seenUid.has(pin.uid) || seenSig.has(sig)) continue;
    seenUid.add(pin.uid);
    seenSig.add(sig);
    deduped.push(pin);
  }
  return sanitizePersistedPins(deduped);
}

async function iterMigWithDualSortedLocksAsync<T>(
  lockPathA: string,
  lockPathB: string,
  fn: () => Promise<T>
): Promise<T> {
  const normA = resolve(lockPathA);
  const normB = resolve(lockPathB);
  if (normA === normB) {
    return await withAdvisoryFileLockAsync(normA, fn);
  }
  const [first, second] = normA < normB ? [normA, normB] : [normB, normA];
  return await withAdvisoryFileLockAsync(first, async () => {
    return await withAdvisoryFileLockAsync(second, fn);
  });
}

export async function migrateLegacyParameterMetadataImpl(
  cfg: IterationStoreConfig,
  modelKey: string,
  options?: { hydrateFromGitAsync?: IterMigGitHydrateFn }
): Promise<LegacyParameterMigrationResult> {
  const modelDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(cfg.realRoot, modelKey)
  );
  const itemsDir = await iterStoreAssertWithinRealRootAsync(cfg.realRoot, join(modelDir, 'items'));
  const initialManifest = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
  if (!initialManifest) {
    return { migratedCount: 0, missingCount: 0, totalCount: 0, iterations: [] };
  }

  const latestOkId = iterMigFindLatestOkId(initialManifest.iterations);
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
            const allowSourceFallback = meta.status === 'ok' && meta.id === latestOkId;
            let sourceCode =
              typeof parsed.sourceCode === 'string' && parsed.sourceCode.length > 0
                ? parsed.sourceCode
                : '';
            if (sourceCode.length === 0) {
              const resolved = await iterStoreResolveExternalFilesAsync({
                realRoot: cfg.realRoot,
                modelDir,
                itemsDir,
                iterationId: meta.id,
                entryFile,
                parsed,
                allowSourceFallback,
              });
              sourceCode = resolved.sourceCode;
              if (
                sourceCode.length === 0 &&
                resolved.missingExternalFiles.length > 0 &&
                options?.hydrateFromGitAsync
              ) {
                const recoveredFiles = await options.hydrateFromGitAsync(
                  modelKey,
                  meta.id,
                  resolved.missingExternalFiles
                );
                const safeEntry = iterStoreNormalizeExternalRelPath(entryFile) ?? entryFile;
                const matched = recoveredFiles.find(
                  (f) =>
                    f.encoding !== 'base64' &&
                    (f.path === safeEntry ||
                      f.path.toLowerCase() === safeEntry.toLowerCase())
                );
                if (matched && matched.content.length > 0) {
                  sourceCode = matched.content;
                }
              }
            }

            const extracted = iterMigExtractParamsFromParsed(parsed, sourceCode);
            if (extracted.recovered && extracted.parameterState !== undefined) {
              updates.set(meta.id, {
                recovered: true,
                parameterState: extracted.parameterState,
                parameterCount: extracted.parameterCount ?? Object.keys(extracted.parameterState).length,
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
      iterations: await iterMigBuildSummariesAsync(cfg, modelDir, latest),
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
      await iterStoreWriteFileAtomicAsync(
        cfg.realRoot,
        join(modelDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
    }

    return {
      migratedCount,
      missingCount,
      totalCount: manifest.iterations.length,
      iterations: await iterMigBuildSummariesAsync(cfg, modelDir, manifest),
    };
  });
}

/**
 * In-place idempotent upgrade for an existing `.openscad_history/<modelKey>/` directory
 * (e.g., early PR #97 `schemaVersion: 1` inline `.bundle.json` / `.bundle.json.gz`,
 * legacy `items/*.off.gz` meshes, missing `source/` or `items/<id>/`, missing `parameterState`).
 * Crash-safe ordering: write & verify new files -> atomically update `manifest.json` -> unlink legacy files.
 */
export async function upgradeModelStoreInPlaceImpl(
  cfg: IterationStoreConfig,
  modelKey: string,
  options?: {
    workspaceRoot?: string;
    filePath?: string;
    hydrateFromGitAsync?: IterMigGitHydrateFn;
    backfillMissingParameters?: boolean;
  }
): Promise<HistoryStoreConversionResult> {
  const emptyResult: HistoryStoreConversionResult = {
    changed: false,
    upgradedBundles: 0,
    movedMeshes: 0,
    mergedIterations: 0,
    migratedParamCount: 0,
    missingParamCount: 0,
    snapshotsForGit: [],
  };

  const modelDir = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(cfg.realRoot, modelKey)
  );
  const existing = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
  if (!existing) {
    return emptyResult;
  }

  const lockPath = await iterStoreAssertWithinRealRootAsync(
    cfg.realRoot,
    join(modelDir, '.manifest.lock')
  );

  return await withAdvisoryFileLockAsync(lockPath, async () => {
    const manifest = await iterStoreReadManifestAsync(cfg.realRoot, modelKey);
    if (!manifest) return emptyResult;

    const itemsDir = await iterStoreAssertWithinRealRootAsync(cfg.realRoot, join(modelDir, 'items'));
    const meshDir = await iterStoreAssertWithinRealRootAsync(
      cfg.realRoot,
      join(modelDir, cfg.meshSubdir)
    );
    const sourceDir = await iterStoreAssertWithinRealRootAsync(
      cfg.realRoot,
      join(modelDir, 'source')
    );

    const explicitBackfill = options?.backfillMissingParameters ?? true;
    const latestOkId = iterMigFindLatestOkId(manifest.iterations);
    let dirty = false;
    let upgradedBundles = 0;
    let movedMeshes = 0;
    let migratedParamCount = 0;
    let missingParamCount = 0;
    const legacyFilesToUnlink: string[] = [];
    const snapshotsForGit: MigratedIterationSnapshot[] = [];
    let latestOkFiles: WorkspaceFilePayload[] | null = null;
    let latestOkEntryFile: string | null = null;

    const desiredRelPath = iterMigComputeWorkspaceRelPath(
      options?.workspaceRoot,
      options?.filePath ?? manifest.filePath
    );
    if (desiredRelPath && manifest.workspaceRelPath !== desiredRelPath) {
      manifest.workspaceRelPath = desiredRelPath;
      if (explicitBackfill) {
        dirty = true;
      }
    }

    for (const meta of manifest.iterations) {
      await new Promise<void>((r) => setImmediate(r));

      // 1. Move legacy items/*.off.gz -> cache/*.off.gz when meshSubdir === 'cache'
      if (
        cfg.meshSubdir === 'cache' &&
        meta.hasCachedMesh &&
        meta.meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
      ) {
        const targetMeshPath = await iterStoreAssertWithinRealRootAsync(
          cfg.realRoot,
          join(meshDir, meta.meshFileName)
        );
        const legacyMeshPath = await iterStoreAssertWithinRealRootAsync(
          cfg.realRoot,
          join(itemsDir, meta.meshFileName)
        );
        const targetExists = await iterStoreIsRegularFileAsync(cfg.realRoot, targetMeshPath);
        const legacyExists = await iterStoreIsRegularFileAsync(cfg.realRoot, legacyMeshPath);
        if (!targetExists && legacyExists) {
          try {
            const meshBuf = await readFile(legacyMeshPath);
            await iterStoreWriteFileAtomicAsync(cfg.realRoot, targetMeshPath, meshBuf);
            meta.meshBytesDisk = meshBuf.byteLength;
            legacyFilesToUnlink.push(legacyMeshPath);
            movedMeshes++;
            dirty = true;
          } catch {
            // Leave legacy mesh intact on read/write error
          }
        } else if (targetExists && legacyExists) {
          // Crash remnant: cache/<mesh> already written and non-empty -> safely queue legacy unlink
          try {
            const targetSt = await lstat(targetMeshPath);
            if (!targetSt.isSymbolicLink() && targetSt.isFile() && targetSt.size > 0) {
              legacyFilesToUnlink.push(legacyMeshPath);
              dirty = true;
            }
          } catch {
            // Leave intact if target stat fails
          }
        }
      }

      // 2. Upgrade inline schemaVersion 1 / .bundle.json.gz bundles or missing externalized files/params
      if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
        continue;
      }
      const oldBundlePath = await iterStoreAssertWithinRealRootAsync(
        cfg.realRoot,
        join(itemsDir, meta.bundleFileName)
      );
      if (!(await iterStoreIsRegularFileAsync(cfg.realRoot, oldBundlePath))) {
        continue;
      }

      try {
        const rawJson = await iterStoreReadTextOrGzipAsync(oldBundlePath);
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

        const targetBundleName = cfg.compressBundles
          ? `${meta.id}.bundle.json.gz`
          : `${meta.id}.bundle.json`;
        const isOldCompressed = meta.bundleFileName !== targetBundleName;

        const rawEntry =
          typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
            ? parsed.entryFile
            : meta.entryFile;
        const safeEntryFile = iterStoreNormalizeExternalRelPath(rawEntry) ?? 'main.scad';

        const allowSourceFallback = meta.status === 'ok' && meta.id === latestOkId;
        const resolved = await iterStoreResolveExternalFilesAsync({
          realRoot: cfg.realRoot,
          modelDir,
          itemsDir,
          iterationId: meta.id,
          entryFile: safeEntryFile,
          parsed,
          allowSourceFallback,
        });

        let effectiveFiles = resolved.files;
        let effectiveSource = resolved.sourceCode;
        if (
          effectiveSource.length === 0 &&
          resolved.missingExternalFiles.length > 0 &&
          options?.hydrateFromGitAsync
        ) {
          const recovered = await options.hydrateFromGitAsync(
            modelKey,
            meta.id,
            resolved.missingExternalFiles
          );
          if (recovered.length > 0) {
            effectiveFiles = [...effectiveFiles, ...recovered];
            const matched = recovered.find(
              (f) =>
                f.encoding !== 'base64' &&
                (f.path === safeEntryFile || f.path.toLowerCase() === safeEntryFile.toLowerCase())
            );
            if (matched) effectiveSource = matched.content;
          }
        }

        const isInlineSchema =
          cfg.externalizeFiles && parsed.schemaVersion !== 2 && effectiveFiles.length > 0;
        const needsParamBackfill =
          (explicitBackfill || isOldCompressed || isInlineSchema) &&
          meta.parameterState === undefined &&
          !meta.parameterMetadataMissing;

        const iterFilesDir = await iterStoreAssertWithinRealRootAsync(
          cfg.realRoot,
          join(itemsDir, meta.id)
        );
        const entryOnDisk = await iterStoreIsRegularFileAsync(
          cfg.realRoot,
          join(iterFilesDir, ...safeEntryFile.split('/'))
        );
        const sourceOnDisk =
          meta.id === latestOkId &&
          (await iterStoreIsRegularFileAsync(
            cfg.realRoot,
            join(sourceDir, ...safeEntryFile.split('/'))
          ));

        const needsExternalWrite =
          cfg.externalizeFiles &&
          effectiveFiles.length > 0 &&
          (isInlineSchema || !entryOnDisk || (meta.id === latestOkId && !sourceOnDisk));

        if (meta.status === 'ok' && meta.id === latestOkId && effectiveFiles.length > 0) {
          latestOkFiles = iterStoreEnsureEntryInFiles(
            safeEntryFile,
            effectiveSource,
            effectiveFiles
          );
          latestOkEntryFile = safeEntryFile;
        }

        if (needsParamBackfill) {
          const extracted = iterMigExtractParamsFromParsed(parsed, effectiveSource);
          if (extracted.recovered && extracted.parameterState !== undefined) {
            meta.parameterState = extracted.parameterState;
            meta.parameterCount = extracted.parameterCount;
            delete meta.parameterMetadataMissing;
            migratedParamCount++;
            dirty = true;
          } else {
            meta.parameterMetadataMissing = true;
            missingParamCount++;
            dirty = true;
          }
        }

        if (isOldCompressed || isInlineSchema || needsExternalWrite) {
          let externalBytes = 0;
          let outPayload: Record<string, unknown> = parsed;

          if (cfg.externalizeFiles && effectiveFiles.length > 0) {
            const normalizedFiles = iterStoreEnsureEntryInFiles(
              safeEntryFile,
              effectiveSource,
              effectiveFiles
            );
            externalBytes = await iterStoreWriteExternalFilesAsync(
              cfg.realRoot,
              iterFilesDir,
              normalizedFiles,
              true
            );
            const { sourceCode: _omit, ...restMeta } = parsed;
            outPayload = {
              ...restMeta,
              schemaVersion: 2,
              entryFile: safeEntryFile,
              externalFilesDir: meta.id,
              files: normalizedFiles.map((f) => ({
                path: f.path,
                encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
                external: true as const,
              })),
              ...(meta.parameterState ? { parameterState: meta.parameterState } : {}),
            };
            snapshotsForGit.push({
              id: meta.id,
              label: meta.label,
              status: meta.status,
              entryFile: safeEntryFile,
              files: normalizedFiles,
              bundleFileName: targetBundleName,
            });
          } else {
            outPayload = {
              ...parsed,
              entryFile: safeEntryFile,
              ...(meta.parameterState ? { parameterState: meta.parameterState } : {}),
            };
          }

          const targetBundlePath = await iterStoreAssertWithinRealRootAsync(
            cfg.realRoot,
            join(itemsDir, targetBundleName)
          );
          const bundleBytes = cfg.compressBundles
            ? await iterStoreGzipAsync(Buffer.from(JSON.stringify(outPayload), 'utf8'))
            : Buffer.from(JSON.stringify(outPayload, null, 2) + '\n', 'utf8');
          await iterStoreWriteFileAtomicAsync(cfg.realRoot, targetBundlePath, bundleBytes);

          if (isOldCompressed && oldBundlePath !== targetBundlePath) {
            legacyFilesToUnlink.push(oldBundlePath);
          }
          meta.entryFile = safeEntryFile;
          meta.bundleFileName = targetBundleName;
          meta.bundleBytesDisk = bundleBytes.byteLength + externalBytes;
          upgradedBundles++;
          dirty = true;
        }
      } catch {
        // Leave corrupt individual bundle untouched
      }
    }

    if (cfg.externalizeFiles && latestOkFiles && latestOkFiles.length > 0 && latestOkEntryFile) {
      const latestSourcePresent = await iterStoreIsRegularFileAsync(
        cfg.realRoot,
        join(sourceDir, ...latestOkEntryFile.split('/'))
      );
      if (upgradedBundles > 0 || !latestSourcePresent) {
        await iterStoreWriteExternalFilesAsync(cfg.realRoot, sourceDir, latestOkFiles, true);
        dirty = true;
      }
    }

    if (dirty) {
      await iterStoreWriteFileAtomicAsync(
        cfg.realRoot,
        join(modelDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
      // Crash-safe: unlink legacy files ONLY AFTER manifest.json has been atomically persisted
      for (const oldPath of legacyFilesToUnlink) {
        await iterStoreSafeUnlinkAsync(cfg.realRoot, oldPath);
      }
    }

    return {
      changed: dirty,
      upgradedBundles,
      movedMeshes,
      mergedIterations: 0,
      migratedParamCount,
      missingParamCount,
      snapshotsForGit,
    };
  });
}

/**
 * Dual-locked, idempotent migration AND split-history merge from `sourceCfg` into `targetCfg`.
 * Supports same-modelKey migration (`defaultStore` -> `.openscad_history`) as well as
 * cross-modelKey relocation/rekeying (`oldModelKey` -> `newModelKey`).
 */
export async function mergeModelFromSourceStoreImpl(
  targetCfg: IterationStoreConfig,
  sourceCfg: IterationStoreConfig,
  params: {
    sourceModelKey: string;
    targetModelKey: string;
    targetIdentity?: ResolvedModelIdentity;
    workspaceRoot?: string;
    allowMergeIntoExisting?: boolean;
  }
): Promise<HistoryStoreConversionResult> {
  const emptyResult: HistoryStoreConversionResult = {
    changed: false,
    upgradedBundles: 0,
    movedMeshes: 0,
    mergedIterations: 0,
    migratedParamCount: 0,
    missingParamCount: 0,
    snapshotsForGit: [],
  };

  const { sourceModelKey, targetModelKey } = params;
  if (
    sourceCfg.realRoot === targetCfg.realRoot &&
    sourceModelKey === targetModelKey
  ) {
    return emptyResult;
  }

  const sourceModelDir = await iterStoreAssertWithinRealRootAsync(
    sourceCfg.realRoot,
    join(sourceCfg.realRoot, sourceModelKey)
  );
  const targetModelDir = await iterStoreAssertWithinRealRootAsync(
    targetCfg.realRoot,
    join(targetCfg.realRoot, targetModelKey)
  );

  // Quick unlocked pre-check: skip if source does not exist or has an active cleared tombstone
  const preSourceManifest = await iterStoreReadManifestHeaderAsync(
    sourceCfg.realRoot,
    sourceModelKey,
    { allowMismatchedModelKey: true }
  );
  if (!preSourceManifest || preSourceManifest.iterations.length === 0) {
    return emptyResult;
  }
  const preMarker = await iterStoreReadMigrationMarkerAsync(sourceCfg.realRoot, sourceModelKey);
  if (iterStoreIsMarkerClearedFor(preMarker, preSourceManifest.updatedAt, params.workspaceRoot)) {
    return emptyResult;
  }

  const sourceLockPath = await iterStoreAssertWithinRealRootAsync(
    sourceCfg.realRoot,
    join(sourceModelDir, '.manifest.lock')
  );
  const targetLockPath = await iterStoreAssertWithinRealRootAsync(
    targetCfg.realRoot,
    join(targetModelDir, '.manifest.lock')
  );

  return await iterMigWithDualSortedLocksAsync(sourceLockPath, targetLockPath, async () => {
    const sourceManifest = await iterStoreReadManifestHeaderAsync(
      sourceCfg.realRoot,
      sourceModelKey,
      { allowMismatchedModelKey: true }
    );
    if (!sourceManifest || sourceManifest.iterations.length === 0) {
      return emptyResult;
    }
    const marker = await iterStoreReadMigrationMarkerAsync(sourceCfg.realRoot, sourceModelKey);
    if (iterStoreIsMarkerClearedFor(marker, sourceManifest.updatedAt, params.workspaceRoot)) {
      return emptyResult;
    }

    const existingTarget = await iterStoreReadManifestAsync(targetCfg.realRoot, targetModelKey);
    if (existingTarget && existingTarget.iterations.length > 0 && !params.allowMergeIntoExisting) {
      return emptyResult;
    }

    const sourceItemsDir = await iterStoreAssertWithinRealRootAsync(
      sourceCfg.realRoot,
      join(sourceModelDir, 'items')
    );
    const targetItemsDir = await iterStoreAssertWithinRealRootAsync(
      targetCfg.realRoot,
      join(targetModelDir, 'items')
    );
    const targetMeshDir = await iterStoreAssertWithinRealRootAsync(
      targetCfg.realRoot,
      join(targetModelDir, targetCfg.meshSubdir)
    );
    const targetSourceDir = await iterStoreAssertWithinRealRootAsync(
      targetCfg.realRoot,
      join(targetModelDir, 'source')
    );

    const existingIds = new Set<string>((existingTarget?.iterations ?? []).map((it) => it.id));
    const existingDedupKeys = new Set<string>(
      (existingTarget?.iterations ?? []).map((it) => `${it.depsSha256}\0${it.status}\0${it.timestamp}`)
    );
    const sourceLatestOkId = iterMigFindLatestOkId(sourceManifest.iterations);

    const addedMetas: StoredIterationMeta[] = [];
    const snapshotsForGit: MigratedIterationSnapshot[] = [];
    let latestAddedOkFiles: WorkspaceFilePayload[] | null = null;
    let latestAddedOkId: string | null = null;
    let latestAddedOkTs = -1;
    let migratedParamCount = 0;
    let missingParamCount = 0;
    let upgradedBundles = 0;
    let movedMeshes = 0;

    for (const meta of sourceManifest.iterations) {
      await new Promise<void>((r) => setImmediate(r));
      const dedupKey = `${meta.depsSha256}\0${meta.status}\0${meta.timestamp}`;
      if (existingIds.has(meta.id) || existingDedupKeys.has(dedupKey)) {
        continue;
      }

      if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
        continue;
      }
      const sourceBundlePath = await iterStoreAssertWithinRealRootAsync(
        sourceCfg.realRoot,
        join(sourceItemsDir, meta.bundleFileName)
      );
      if (!(await iterStoreIsRegularFileAsync(sourceCfg.realRoot, sourceBundlePath))) {
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        const rawJson = await iterStoreReadTextOrGzipAsync(sourceBundlePath);
        const obj = JSON.parse(rawJson) as unknown;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          continue;
        }
        parsed = obj as Record<string, unknown>;
      } catch {
        // Never push corrupt/unreadable bundle refs into the target manifest
        continue;
      }

      const rawEntry =
        typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
          ? parsed.entryFile
          : meta.entryFile;
      const safeEntryFile = iterStoreNormalizeExternalRelPath(rawEntry) ?? 'main.scad';

      const allowSourceFallback = meta.status === 'ok' && meta.id === sourceLatestOkId;
      const resolved = await iterStoreResolveExternalFilesAsync({
        realRoot: sourceCfg.realRoot,
        modelDir: sourceModelDir,
        itemsDir: sourceItemsDir,
        iterationId: meta.id,
        entryFile: safeEntryFile,
        parsed,
        allowSourceFallback,
      });
      const legacyFiles =
        resolved.files.length > 0
          ? resolved.files
          : iterStoreSanitizeWorkspaceFiles(parsed.files);
      const effectiveSource = resolved.sourceCode;

      const cloned: StoredIterationMeta = {
        ...meta,
        entryFile: safeEntryFile,
      };

      // Backfill missing parameterState in the same migration pass
      if (cloned.parameterState === undefined && !cloned.parameterMetadataMissing) {
        const extracted = iterMigExtractParamsFromParsed(parsed, effectiveSource);
        if (extracted.recovered && extracted.parameterState !== undefined) {
          cloned.parameterState = extracted.parameterState;
          cloned.parameterCount = extracted.parameterCount;
          delete cloned.parameterMetadataMissing;
          migratedParamCount++;
        } else {
          cloned.parameterMetadataMissing = true;
          missingParamCount++;
        }
      }

      const targetBundleName = targetCfg.compressBundles
        ? `${cloned.id}.bundle.json.gz`
        : `${cloned.id}.bundle.json`;

      let outPayload: Record<string, unknown> = {
        ...parsed,
        entryFile: safeEntryFile,
        ...(cloned.parameterState ? { parameterState: cloned.parameterState } : {}),
      };
      let externalBytes = 0;

      if (targetCfg.externalizeFiles) {
        const hasAnyContent = effectiveSource.length > 0 || legacyFiles.length > 0;
        const effectiveFiles = hasAnyContent
          ? iterStoreEnsureEntryInFiles(safeEntryFile, effectiveSource, legacyFiles)
          : [];
        if (effectiveFiles.length > 0) {
          externalBytes = await iterStoreWriteExternalFilesAsync(
            targetCfg.realRoot,
            join(targetItemsDir, cloned.id),
            effectiveFiles,
            true
          );
          if (cloned.status === 'ok' && cloned.timestamp >= latestAddedOkTs) {
            latestAddedOkTs = cloned.timestamp;
            latestAddedOkFiles = effectiveFiles;
            latestAddedOkId = cloned.id;
          }
          const { sourceCode: _omittedSource, ...restMeta } = parsed;
          outPayload = {
            ...restMeta,
            schemaVersion: 2,
            entryFile: safeEntryFile,
            externalFilesDir: cloned.id,
            files: effectiveFiles.map((f) => ({
              path: f.path,
              encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
              external: true as const,
            })),
            ...(cloned.parameterState ? { parameterState: cloned.parameterState } : {}),
          };
          snapshotsForGit.push({
            id: cloned.id,
            label: cloned.label,
            status: cloned.status,
            entryFile: safeEntryFile,
            files: effectiveFiles,
            bundleFileName: targetBundleName,
          });
        }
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
      upgradedBundles++;

      if (
        meta.hasCachedMesh &&
        meta.meshFileName &&
        ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
      ) {
        const legacyMeshPath = await iterStoreResolveExistingMeshPathAsync(
          sourceCfg.realRoot,
          sourceCfg.meshSubdir,
          sourceModelDir,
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
            movedMeshes++;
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

      addedMetas.push(cloned);
      existingIds.add(cloned.id);
      existingDedupKeys.add(dedupKey);
    }

    if (addedMetas.length === 0) {
      // Still record migration marker so we don't re-scan an already-superseded legacy store
      if (!marker || marker.migratedToModelKey !== targetModelKey) {
        try {
          await iterStoreWriteMigrationMarkerAsync(sourceCfg.realRoot, sourceModelKey, {
            schemaVersion: 1,
            modelKey: sourceModelKey,
            ...(params.workspaceRoot ? { migratedToWorkspaceRoot: resolve(params.workspaceRoot) } : {}),
            migratedToModelKey: targetModelKey,
            migratedAt: Date.now(),
          });
        } catch {
          // Best-effort: tolerate read-only legacy backup directories
        }
      }
      return emptyResult;
    }

    // Union iterations: sort by (timestamp, index, id) across merged stores,
    // keep monotonic contiguous index 1..N & labels v1..vN while preserving non-colliding IDs.
    const existingList = existingTarget?.iterations ?? [];
    const unioned = [...existingList, ...addedMetas];
    if (existingList.length > 0) {
      unioned.sort(
        (a, b) => a.timestamp - b.timestamp || a.index - b.index || a.id.localeCompare(b.id)
      );
      for (let i = 0; i < unioned.length; i++) {
        unioned[i].index = i + 1;
        unioned[i].label = `v${i + 1}`;
      }
    }

    // Ensure snapshotsForGit are in chronological order matching unioned AND carry reindexed labels
    const orderById = new Map<string, number>();
    const labelById = new Map<string, string>();
    unioned.forEach((it, idx) => {
      orderById.set(it.id, idx);
      labelById.set(it.id, it.label);
    });
    snapshotsForGit.sort(
      (a, b) => (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0)
    );
    for (const snap of snapshotsForGit) {
      const updatedLabel = labelById.get(snap.id);
      if (updatedLabel) {
        snap.label = updatedLabel;
      }
    }

    // Update target `source/` ONLY if our migrated latest ok is the newest ok overall (or target had no source/)
    const finalLatestOk = [...unioned].reverse().find((it) => it.status === 'ok');
    if (
      targetCfg.externalizeFiles &&
      latestAddedOkFiles &&
      latestAddedOkFiles.length > 0 &&
      (!existingList.length || (finalLatestOk && latestAddedOkId === finalLatestOk.id))
    ) {
      await iterStoreWriteExternalFilesAsync(
        targetCfg.realRoot,
        targetSourceDir,
        latestAddedOkFiles,
        true
      );
    }

    const identity = params.targetIdentity;
    const resolvedFilePath = identity?.filePath ?? existingTarget?.filePath ?? sourceManifest.filePath;
    const workspaceRelPath =
      iterMigComputeWorkspaceRelPath(params.workspaceRoot, resolvedFilePath) ??
      existingTarget?.workspaceRelPath ??
      sourceManifest.workspaceRelPath;

    const prevMigratedKeys = new Set<string>([
      ...(existingTarget?.migratedFromModelKeys ?? []),
      ...(sourceManifest.migratedFromModelKeys ?? []),
    ]);
    if (sourceModelKey !== targetModelKey && isValidModelKey(sourceModelKey)) {
      prevMigratedKeys.add(sourceModelKey);
    }
    prevMigratedKeys.delete(targetModelKey);
    const migratedFromModelKeys = [...prevMigratedKeys].slice(0, 16);

    let maxIdx = 0;
    let maxUpdatedAt = existingTarget?.updatedAt ?? 0;
    for (const it of unioned) {
      if (it.index > maxIdx) maxIdx = it.index;
      if (it.timestamp > maxUpdatedAt) maxUpdatedAt = it.timestamp;
    }

    const nextManifest: StoredModelManifest = {
      schemaVersion: 1,
      modelKey: targetModelKey,
      canonicalId:
        identity?.canonicalId ??
        existingTarget?.canonicalId ??
        (resolvedFilePath ? `file:${resolvedFilePath}` : sourceManifest.canonicalId),
      displayName: identity?.displayName ?? existingTarget?.displayName ?? sourceManifest.displayName,
      ...(resolvedFilePath ? { filePath: resolvedFilePath } : {}),
      ...(workspaceRelPath ? { workspaceRelPath } : {}),
      ...(migratedFromModelKeys.length > 0 ? { migratedFromModelKeys } : {}),
      isInline: identity ? identity.isInline : (existingTarget?.isInline ?? sourceManifest.isInline),
      nextIndex: Math.max(
        1,
        existingTarget?.nextIndex ?? 1,
        sourceManifest.nextIndex,
        maxIdx + 1
      ),
      updatedAt: Math.max(maxUpdatedAt, sourceManifest.updatedAt, Date.now()),
      iterations: unioned,
    };

    await iterStoreWriteFileAtomicAsync(
      targetCfg.realRoot,
      join(targetModelDir, 'manifest.json'),
      JSON.stringify(nextManifest, null, 2)
    );

    // Merge pins deduplicated (never fail migration on unreadable pins)
    const [targetPinsRes, sourcePinsRes] = await Promise.all([
      iterStoreReadPinsAsync(targetCfg.realRoot, targetModelKey),
      iterStoreReadPinsAsync(sourceCfg.realRoot, sourceModelKey),
    ]);
    const sourcePins = sourcePinsRes.ok ? sourcePinsRes.pins : [];
    const targetPins = targetPinsRes.ok ? targetPinsRes.pins : [];
    if (sourcePins.length > 0) {
      const mergedPins = iterMigMergePins(targetPins, sourcePins);
      await iterStoreWritePinsAsync(targetCfg.realRoot, targetModelKey, mergedPins);
    }

    // Non-destructive tombstone in source store (preserves source files as backup; tolerate read-only legacy dirs)
    try {
      await iterStoreWriteMigrationMarkerAsync(sourceCfg.realRoot, sourceModelKey, {
        schemaVersion: 1,
        modelKey: sourceModelKey,
        ...(params.workspaceRoot ? { migratedToWorkspaceRoot: resolve(params.workspaceRoot) } : {}),
        migratedToModelKey: targetModelKey,
        migratedAt: Date.now(),
      });
    } catch {
      // Best-effort: tolerate read-only legacy backup directories
    }

    return {
      changed: true,
      upgradedBundles,
      movedMeshes,
      mergedIterations: addedMetas.length,
      migratedParamCount,
      missingParamCount,
      ...(sourceModelKey !== targetModelKey ? { rekeyedFromModelKey: sourceModelKey } : {}),
      snapshotsForGit,
    };
  });
}

export async function migrateModelFromLegacyStoreImpl(
  targetCfg: IterationStoreConfig,
  legacyCfg: IterationStoreConfig,
  modelKey: string
): Promise<boolean> {
  const res = await mergeModelFromSourceStoreImpl(targetCfg, legacyCfg, {
    sourceModelKey: modelKey,
    targetModelKey: modelKey,
    allowMergeIntoExisting: false,
  });
  return res.changed;
}

/**
 * High-confidence, read-only scan for relocated, cloned, symlink-aliased, or case-variant
 * model histories inside `cfg.realRoot` (strictly rejecting symlinks).
 */
export async function findRelocatedModelCandidatesImpl(
  cfg: IterationStoreConfig,
  identity: ResolvedModelIdentity,
  workspaceRoot?: string
): Promise<IterMigRelocatedCandidate[]> {
  if (identity.isInline || !identity.filePath) {
    return [];
  }

  let entries: Dirent[];
  try {
    entries = await readdir(cfg.realRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const targetRelPath = iterMigComputeWorkspaceRelPath(workspaceRoot, identity.filePath);
  const targetBaseLower = basename(identity.filePath).toLowerCase();
  const targetPathLower = resolve(identity.filePath).toLowerCase();
  const isCaseInsensitiveOs = process.platform === 'darwin' || process.platform === 'win32';

  let targetDev: bigint | null = null;
  let targetIno: bigint | null = null;
  try {
    const st = await stat(identity.filePath, { bigint: true });
    if (st.ino !== 0n) {
      targetDev = st.dev;
      targetIno = st.ino;
    }
  } catch {
    // Non-fatal if file is not currently stat-able
  }

  const highConfidence: IterMigRelocatedCandidate[] = [];
  const orphanedNameMatches: IterMigRelocatedCandidate[] = [];

  for (const entry of entries) {
    if (
      entry.isSymbolicLink() ||
      !entry.isDirectory() ||
      !isValidModelKey(entry.name) ||
      entry.name === identity.modelKey
    ) {
      continue;
    }

    const dirPath = join(cfg.realRoot, entry.name);
    try {
      const dirSt = await lstat(dirPath);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
    } catch {
      continue;
    }

    const manifest = await iterStoreReadManifestHeaderAsync(cfg.realRoot, entry.name, {
      allowMismatchedModelKey: true,
    });
    if (!manifest || manifest.isInline || manifest.iterations.length === 0) {
      continue;
    }

    const marker = await iterStoreReadMigrationMarkerAsync(cfg.realRoot, entry.name);
    if (
      marker?.migratedToModelKey === identity.modelKey ||
      iterStoreIsMarkerClearedFor(marker, manifest.updatedAt, workspaceRoot)
    ) {
      continue;
    }

    // 1. Exact workspace-relative path match
    if (targetRelPath && manifest.workspaceRelPath) {
      const relMatches = isCaseInsensitiveOs
        ? manifest.workspaceRelPath.toLowerCase() === targetRelPath.toLowerCase()
        : manifest.workspaceRelPath === targetRelPath;
      if (relMatches) {
        highConfidence.push({ oldModelKey: entry.name, manifest, reason: 'workspace_rel_path' });
        continue;
      }
    }

    // 2. Same inode (symlink alias or APFS/NTFS case rename)
    if (targetDev !== null && targetIno !== null && manifest.filePath) {
      try {
        const oldSt = await stat(manifest.filePath, { bigint: true });
        if (oldSt.ino !== 0n && oldSt.dev === targetDev && oldSt.ino === targetIno) {
          highConfidence.push({ oldModelKey: entry.name, manifest, reason: 'same_inode' });
          continue;
        }
      } catch {
        // Old path may no longer exist (moved repo)
      }
    }

    // 3. Case-insensitive identical path on macOS/Windows
    if (
      isCaseInsensitiveOs &&
      manifest.filePath &&
      resolve(manifest.filePath).toLowerCase() === targetPathLower
    ) {
      highConfidence.push({ oldModelKey: entry.name, manifest, reason: 'case_path' });
      continue;
    }

    // 4. Orphaned manifest inside the SAME workspace whose old filePath no longer exists
    //    AND whose filename matches targetBaseLower (and entryFile matches if present)
    if (workspaceRoot && manifest.filePath) {
      let oldPathStillExists = false;
      try {
        await lstat(manifest.filePath);
        oldPathStillExists = true;
      } catch {
        oldPathStillExists = false;
      }
      if (!oldPathStillExists) {
        const oldBaseLower = basename(manifest.filePath).toLowerCase();
        const dispBaseLower = basename(manifest.displayName || '').toLowerCase();
        const nameMatches = oldBaseLower === targetBaseLower || dispBaseLower === targetBaseLower;
        const lastIterEntry = manifest.iterations[manifest.iterations.length - 1]?.entryFile;
        const normEntry = lastIterEntry ? iterStoreNormalizeExternalRelPath(lastIterEntry) : null;
        const entryMatches =
          !normEntry ||
          (targetRelPath && normEntry.toLowerCase() === targetRelPath.toLowerCase()) ||
          basename(normEntry).toLowerCase() === targetBaseLower;
        if (nameMatches && entryMatches) {
          orphanedNameMatches.push({
            oldModelKey: entry.name,
            manifest,
            reason: 'unique_orphaned_name',
          });
        }
      }
    }
  }

  if (highConfidence.length > 0) {
    return highConfidence;
  }
  // Only return orphaned filename match when strictly unambiguous (exactly 1 candidate)
  return orphanedNameMatches.length === 1 ? orphanedNameMatches : [];
}

export async function rekeyModelDirectoryImpl(
  cfg: IterationStoreConfig,
  oldModelKey: string,
  newIdentity: ResolvedModelIdentity,
  workspaceRoot?: string
): Promise<HistoryStoreConversionResult> {
  if (!isValidModelKey(oldModelKey) || !isValidModelKey(newIdentity.modelKey)) {
    return {
      changed: false,
      upgradedBundles: 0,
      movedMeshes: 0,
      mergedIterations: 0,
      migratedParamCount: 0,
      missingParamCount: 0,
      snapshotsForGit: [],
    };
  }
  return await mergeModelFromSourceStoreImpl(cfg, cfg, {
    sourceModelKey: oldModelKey,
    targetModelKey: newIdentity.modelKey,
    targetIdentity: newIdentity,
    workspaceRoot,
    allowMergeIntoExisting: true,
  });
}
