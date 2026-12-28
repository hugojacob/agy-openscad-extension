// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { Dirent } from 'node:fs';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { lstat, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  buildIterationParameterSnapshot,
  computeCompactUnifiedDiff,
  selectStandaloneTimelineEntries,
} from '../shared/iterationHistory.ts';
import { parseCustomizerParameters } from '../shared/openscadParser.ts';
import type {
  BoundingBox,
  CustomizerParameter,
  IterationSummary,
  LogEntry,
  ParameterValue,
  RenderBackend,
  StandaloneTimelineEntry,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';
import type { SpatialPin } from '../shared/spatialPins.ts';
import { withAdvisoryFileLockAsync } from './atomicFs.ts';
import {
  computeModelKey,
  iterStoreAssertWithinRealRoot,
  iterStoreAssertWithinRealRootAsync,
  iterStoreEnsureSafeRootDir,
  iterStoreGunzipAsync,
  iterStoreIsRegularFile,
  iterStoreMeasureDirBytes,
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
  iterStoreUnlinkMeshFileAsync,
  iterStoreUnlinkMeshFileSync,
  iterStoreWriteExternalFilesAsync,
  iterStoreWriteFileAtomic,
  iterStoreWriteFileAtomicAsync,
  iterStoreWritePinsAsync,
  iterStoreWritePinsSync,
  resolveIterationStoreDir,
} from './iterationStoreFs.ts';
import {
  iterStoreParseEnvInt,
  iterStoreSanitizeLogs,
  iterStoreSanitizeOverrides,
  sanitizePersistedPins,
} from './iterationStoreSanitizers.ts';
import {
  ITERATION_MIN_TOTAL_BYTES,
  ITERATION_SAFE_FILENAME_RE,
  MAX_ITERATIONS_PER_MODEL,
  MAX_ITERATION_STORE_BYTES,
  VALID_ITERATION_ID_RE,
  VALID_MODEL_KEY_RE,
  isValidIterationId,
  isValidModelKey,
  type ExternalIterationFileRef,
  type IterationDiffContextItem,
  type IterationStoreConfig,
  type IterationStoreOptions,
  type LegacyParameterMigrationResult,
  type LoadedIterationRecord,
  type RecordIterationInput,
  type RecordIterationResult,
  type ResolvedModelIdentity,
  type StoredIterationMeta,
  type StoredModelInfo,
  type StoredModelManifest,
} from './iterationStoreTypes.ts';
import {
  cacheIterationMeshAsyncImpl,
  cacheIterationMeshSyncImpl,
  migrateLegacyParameterMetadataImpl,
  migrateModelFromLegacyStoreImpl,
  recordIterationAsyncImpl,
  recordIterationSyncImpl,
} from './iterationStoreWrite.ts';

export {
  MAX_ITERATIONS_PER_MODEL,
  MAX_ITERATION_STORE_BYTES,
  VALID_ITERATION_ID_RE,
  VALID_MODEL_KEY_RE,
  computeModelKey,
  isValidIterationId,
  isValidModelKey,
  resolveIterationStoreDir,
  sanitizePersistedPins,
};

export type {
  ExternalIterationFileRef,
  IterationDiffContextItem,
  IterationStoreOptions,
  LegacyParameterMigrationResult,
  LoadedIterationRecord,
  RecordIterationInput,
  RecordIterationResult,
  ResolvedModelIdentity,
  StoredModelInfo,
};

export class IterationStore {
  private readonly storageRoot: string;
  private readonly realRoot: string;
  private readonly maxIterationsPerModel: number;
  private readonly maxTotalBytes: number;
  private readonly compressBundles: boolean;
  private readonly meshSubdir: 'items' | 'cache';
  private readonly externalizeFiles: boolean;
  private lastRecordedTs = 0;

  constructor(options?: IterationStoreOptions) {
    const env = options?.env ?? process.env;
    this.compressBundles = options?.compressBundles !== false;
    this.meshSubdir = options?.meshSubdir === 'cache' ? 'cache' : 'items';
    this.externalizeFiles = options?.externalizeFiles ?? !this.compressBundles;

    const rawMaxIters = options?.maxIterationsPerModel;
    this.maxIterationsPerModel =
      typeof rawMaxIters === 'number' && Number.isFinite(rawMaxIters)
        ? Math.max(1, Math.floor(rawMaxIters))
        : iterStoreParseEnvInt(
            env.OPENSCAD_MAX_ITERATIONS_PER_MODEL,
            MAX_ITERATIONS_PER_MODEL,
            1
          );

    const rawMaxBytes = options?.maxTotalBytes;
    this.maxTotalBytes =
      typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
        ? Math.max(ITERATION_MIN_TOTAL_BYTES, Math.floor(rawMaxBytes))
        : iterStoreParseEnvInt(
            env.OPENSCAD_ITERATIONS_MAX_BYTES,
            MAX_ITERATION_STORE_BYTES,
            ITERATION_MIN_TOTAL_BYTES
          );

    if (options?.rootDir) {
      const explicitDir = resolve(options.rootDir);
      this.realRoot = iterStoreEnsureSafeRootDir(explicitDir, false);
      this.storageRoot = explicitDir;
    } else {
      const preferred = resolveIterationStoreDir(env);
      const isTmpPreferred = preferred === join(tmpdir(), 'openscad-iterations');
      try {
        this.realRoot = iterStoreEnsureSafeRootDir(preferred, isTmpPreferred);
        this.storageRoot = preferred;
      } catch (err) {
        if (err instanceof Error && /symlink|not owned by the current user/i.test(err.message)) {
          throw err;
        }
        const fallback = join(tmpdir(), 'openscad-iterations');
        this.realRoot = iterStoreEnsureSafeRootDir(fallback, true);
        this.storageRoot = fallback;
      }
    }
  }

  get rootDir(): string {
    return this.storageRoot;
  }

  get limits(): { maxIterationsPerModel: number; maxTotalBytes: number } {
    return {
      maxIterationsPerModel: this.maxIterationsPerModel,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  private getConfig(): IterationStoreConfig {
    return {
      realRoot: this.realRoot,
      maxIterationsPerModel: this.maxIterationsPerModel,
      maxTotalBytes: this.maxTotalBytes,
      compressBundles: this.compressBundles,
      meshSubdir: this.meshSubdir,
      externalizeFiles: this.externalizeFiles,
      allocateTimestamp: (explicitTs) => this.allocateTimestamp(explicitTs),
    };
  }

  private assertModelKey(modelKey: string): void {
    if (!isValidModelKey(modelKey)) {
      throw new Error(`Invalid modelKey: "${String(modelKey)}"`);
    }
  }

  private assertIterationId(iterationId: string): void {
    if (!isValidIterationId(iterationId)) {
      throw new Error(`Invalid iterationId: "${String(iterationId)}"`);
    }
  }

  private getModelDir(modelKey: string): string {
    this.assertModelKey(modelKey);
    return iterStoreAssertWithinRealRoot(this.realRoot, join(this.realRoot, modelKey));
  }

  private getItemsDir(modelDir: string): string {
    return iterStoreAssertWithinRealRoot(this.realRoot, join(modelDir, 'items'));
  }

  private getIterationFilesDir(itemsDir: string, iterationId: string): string {
    this.assertIterationId(iterationId);
    return iterStoreAssertWithinRealRoot(this.realRoot, join(itemsDir, iterationId));
  }

  private allocateTimestamp(explicitTimestamp?: number): number {
    if (typeof explicitTimestamp === 'number' && Number.isFinite(explicitTimestamp)) {
      const floored = Math.floor(explicitTimestamp);
      if (floored > this.lastRecordedTs) {
        this.lastRecordedTs = floored;
      }
      return floored;
    }
    const next = Math.max(Date.now(), this.lastRecordedTs + 1);
    this.lastRecordedTs = next;
    return next;
  }

  private readBundleSourceCodeSync(itemsDir: string, meta: StoredIterationMeta): string | undefined {
    if (!meta.bundleFileName || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) {
      return undefined;
    }
    const bundlePath = join(itemsDir, meta.bundleFileName);
    if (!iterStoreIsRegularFile(this.realRoot, bundlePath)) {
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
        realRoot: this.realRoot,
        modelDir: join(itemsDir, '..'),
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

  recordIteration(input: RecordIterationInput): RecordIterationResult {
    return recordIterationSyncImpl(this.getConfig(), input);
  }

  async recordIterationAsync(input: RecordIterationInput): Promise<RecordIterationResult> {
    return await recordIterationAsyncImpl(this.getConfig(), input);
  }

  listIterations(modelKey: string): IterationSummary[] {
    this.assertModelKey(modelKey);
    const modelDir = this.getModelDir(modelKey);
    const manifest = iterStoreReadManifestSync(this.realRoot, modelKey);
    if (!manifest) {
      return [];
    }
    return manifest.iterations.map((meta) =>
      iterStoreMetaToSummarySync(this.realRoot, this.meshSubdir, modelDir, meta)
    );
  }

  async listIterationsAsync(modelKey: string): Promise<IterationSummary[]> {
    this.assertModelKey(modelKey);
    const modelDir = await iterStoreAssertWithinRealRootAsync(
      this.realRoot,
      join(this.realRoot, modelKey)
    );
    const manifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);
    if (!manifest) {
      return [];
    }
    const out: IterationSummary[] = [];
    for (const meta of manifest.iterations) {
      out.push(await iterStoreMetaToSummaryAsync(this.realRoot, this.meshSubdir, modelDir, meta));
    }
    return out;
  }

  countPendingLegacyParameterMigration(modelKey: string): number {
    this.assertModelKey(modelKey);
    const manifest = iterStoreReadManifestSync(this.realRoot, modelKey);
    if (!manifest) {
      return 0;
    }
    let count = 0;
    for (const meta of manifest.iterations) {
      if (meta.parameterState === undefined && !meta.parameterMetadataMissing) {
        count++;
      }
    }
    return count;
  }

  async countPendingLegacyParameterMigrationAsync(modelKey: string): Promise<number> {
    this.assertModelKey(modelKey);
    const manifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);
    if (!manifest) {
      return 0;
    }
    let count = 0;
    for (const meta of manifest.iterations) {
      if (meta.parameterState === undefined && !meta.parameterMetadataMissing) {
        count++;
      }
    }
    return count;
  }

  async migrateLegacyParameterMetadata(modelKey: string): Promise<LegacyParameterMigrationResult> {
    this.assertModelKey(modelKey);
    return await migrateLegacyParameterMetadataImpl(this.getConfig(), modelKey);
  }

  getModelInfo(modelKey: string): StoredModelInfo | null {
    this.assertModelKey(modelKey);
    const manifest = iterStoreReadManifestSync(this.realRoot, modelKey);
    if (!manifest) {
      return null;
    }
    return {
      modelKey: manifest.modelKey,
      canonicalId: manifest.canonicalId,
      displayName: manifest.displayName,
      ...(manifest.filePath ? { filePath: manifest.filePath } : {}),
      isInline: manifest.isInline,
      nextIndex: manifest.nextIndex,
    };
  }

  async getModelInfoAsync(modelKey: string): Promise<StoredModelInfo | null> {
    this.assertModelKey(modelKey);
    const manifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);
    if (!manifest) {
      return null;
    }
    return {
      modelKey: manifest.modelKey,
      canonicalId: manifest.canonicalId,
      displayName: manifest.displayName,
      ...(manifest.filePath ? { filePath: manifest.filePath } : {}),
      isInline: manifest.isInline,
      nextIndex: manifest.nextIndex,
    };
  }

  findModelByDisplayName(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean }
  ): StoredModelInfo | null {
    const trimmed = typeof displayName === 'string' ? displayName.trim() : '';
    if (!trimmed) {
      return null;
    }
    const targetBase = basename(trimmed);
    if (!targetBase || targetBase === '.' || targetBase === '..') {
      return null;
    }
    const targetLower = targetBase.toLowerCase();
    const normalizedSource =
      typeof sourceCode === 'string' && sourceCode.length > 0
        ? sourceCode.replace(/\r\n/g, '\n')
        : null;
    if (options?.requireSourceMatch && normalizedSource === null) {
      return null;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(this.realRoot, { withFileTypes: true });
    } catch {
      return null;
    }

    let best: { score: number; updatedAt: number; manifest: StoredModelManifest } | null = null;

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      const manifest = iterStoreReadManifestSync(this.realRoot, entry.name);
      if (!manifest || manifest.iterations.length === 0) {
        continue;
      }
      const candidateBase = basename(manifest.displayName || '');
      if (!candidateBase) {
        continue;
      }
      const exactName = candidateBase === targetBase;
      const ciName = !exactName && candidateBase.toLowerCase() === targetLower;
      if (!exactName && !ciName) {
        continue;
      }

      let score = exactName ? 20 : 10;
      if (!manifest.isInline) {
        score += 5;
      }

      let matchedSource = false;
      if (normalizedSource !== null) {
        const itemsDir = this.getItemsDir(this.getModelDir(manifest.modelKey));
        const checkStart = Math.max(0, manifest.iterations.length - 5);
        for (let i = manifest.iterations.length - 1; i >= checkStart; i--) {
          const meta = manifest.iterations[i];
          const bundleSource = this.readBundleSourceCodeSync(itemsDir, meta);
          if (
            typeof bundleSource === 'string' &&
            bundleSource.replace(/\r\n/g, '\n') === normalizedSource
          ) {
            score += i === manifest.iterations.length - 1 ? 100 : 60;
            matchedSource = true;
            break;
          }
        }
      }
      if (options?.requireSourceMatch && !matchedSource) {
        continue;
      }

      if (
        !best ||
        score > best.score ||
        (score === best.score && manifest.updatedAt > best.updatedAt)
      ) {
        best = { score, updatedAt: manifest.updatedAt, manifest };
      }
    }

    if (!best) {
      return null;
    }
    const m = best.manifest;
    return {
      modelKey: m.modelKey,
      canonicalId: m.canonicalId,
      displayName: m.displayName,
      ...(m.filePath ? { filePath: m.filePath } : {}),
      isInline: m.isInline,
      nextIndex: m.nextIndex,
    };
  }

  async findModelByDisplayNameAsync(
    displayName: string,
    sourceCode?: string,
    options?: { requireSourceMatch?: boolean }
  ): Promise<StoredModelInfo | null> {
    const trimmed = typeof displayName === 'string' ? displayName.trim() : '';
    if (!trimmed) return null;
    const targetBase = basename(trimmed);
    if (!targetBase || targetBase === '.' || targetBase === '..') return null;
    const targetLower = targetBase.toLowerCase();
    const normalizedSource =
      typeof sourceCode === 'string' && sourceCode.length > 0
        ? sourceCode.replace(/\r\n/g, '\n')
        : null;
    if (options?.requireSourceMatch && normalizedSource === null) return null;

    let entries: Dirent[];
    try {
      entries = await readdir(this.realRoot, { withFileTypes: true });
    } catch {
      return null;
    }

    let best: { score: number; updatedAt: number; manifest: StoredModelManifest } | null = null;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      const manifest = await iterStoreReadManifestAsync(this.realRoot, entry.name);
      if (!manifest || manifest.iterations.length === 0) continue;
      const candidateBase = basename(manifest.displayName || '');
      if (!candidateBase) continue;
      const exactName = candidateBase === targetBase;
      const ciName = !exactName && candidateBase.toLowerCase() === targetLower;
      if (!exactName && !ciName) continue;

      let score = exactName ? 20 : 10;
      if (!manifest.isInline) score += 5;

      let matchedSource = false;
      if (normalizedSource !== null) {
        const checkStart = Math.max(0, manifest.iterations.length - 5);
        for (let i = manifest.iterations.length - 1; i >= checkStart; i--) {
          const loaded = await this.getIterationAsync(manifest.modelKey, manifest.iterations[i].id);
          if (loaded && loaded.sourceCode.replace(/\r\n/g, '\n') === normalizedSource) {
            score += i === manifest.iterations.length - 1 ? 100 : 60;
            matchedSource = true;
            break;
          }
        }
      }
      if (options?.requireSourceMatch && !matchedSource) continue;

      if (
        !best ||
        score > best.score ||
        (score === best.score && manifest.updatedAt > best.updatedAt)
      ) {
        best = { score, updatedAt: manifest.updatedAt, manifest };
      }
    }

    if (!best) return null;
    const m = best.manifest;
    return {
      modelKey: m.modelKey,
      canonicalId: m.canonicalId,
      displayName: m.displayName,
      ...(m.filePath ? { filePath: m.filePath } : {}),
      isInline: m.isInline,
      nextIndex: m.nextIndex,
    };
  }

  getIteration(modelKey: string, iterationId: string): LoadedIterationRecord | null {
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);

    const modelDir = this.getModelDir(modelKey);
    const itemsDir = this.getItemsDir(modelDir);
    const manifest = iterStoreReadManifestSync(this.realRoot, modelKey);
    if (!manifest) return null;

    const meta = manifest.iterations.find((it) => it.id === iterationId);
    if (!meta || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) return null;

    const bundlePath = iterStoreAssertWithinRealRoot(
      this.realRoot,
      join(itemsDir, meta.bundleFileName)
    );
    if (!existsSync(bundlePath)) return null;

    let latestOkId: string | undefined;
    for (let i = manifest.iterations.length - 1; i >= 0; i--) {
      if (manifest.iterations[i].status === 'ok') {
        latestOkId = manifest.iterations[i].id;
        break;
      }
    }
    const allowSourceFallback = meta.status === 'ok' && meta.id === latestOkId;

    let entryFile = meta.entryFile;
    let sourceCode = '';
    let files: WorkspaceFilePayload[] = [];
    let overrides: Record<string, ParameterValue> = {};
    let backend: RenderBackend = meta.backend;
    let rawParameters: CustomizerParameter[] | undefined;
    let rawParameterState: Record<string, ParameterValue> | undefined;
    let rawTriggeringPins: SpatialPin[] | undefined;
    let logs: LogEntry[] = [];
    let missingExternalFiles: ExternalIterationFileRef[] = [];

    try {
      const st = lstatSync(bundlePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const parsed = JSON.parse(iterStoreReadTextOrGzipSync(bundlePath)) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      entryFile =
        typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
          ? parsed.entryFile
          : meta.entryFile;
      const hydrated = iterStoreResolveExternalFilesSync({
        realRoot: this.realRoot,
        modelDir,
        itemsDir,
        iterationId: meta.id,
        entryFile,
        parsed,
        allowSourceFallback,
      });
      sourceCode = hydrated.sourceCode;
      files = hydrated.files;
      missingExternalFiles = hydrated.missingExternalFiles;
      overrides = iterStoreSanitizeOverrides(parsed.overrides);
      backend = parsed.backend === 'cgal' ? 'cgal' : meta.backend;
      rawParameters = Array.isArray(parsed.parameters)
        ? (parsed.parameters as CustomizerParameter[])
        : undefined;
      rawParameterState =
        parsed.parameterState &&
        typeof parsed.parameterState === 'object' &&
        !Array.isArray(parsed.parameterState)
          ? iterStoreSanitizeOverrides(parsed.parameterState)
          : undefined;
      rawTriggeringPins = Array.isArray(parsed.triggeringPins)
        ? sanitizePersistedPins(parsed.triggeringPins)
        : undefined;
      logs = iterStoreSanitizeLogs(parsed.logs);
    } catch {
      return null;
    }

    const baseSummary = iterStoreMetaToSummarySync(this.realRoot, this.meshSubdir, modelDir, meta);
    const assembled = this.assembleLoadedRecord({
      meta,
      baseSummary,
      entryFile,
      sourceCode,
      files,
      overrides,
      backend,
      rawParameters,
      rawParameterState,
      rawTriggeringPins,
      logs,
      missingExternalFiles,
    });
    if (meta.status === 'error') {
      return { ...assembled, dataText: undefined, needsRerender: false };
    }

    if (
      meta.hasCachedMesh &&
      meta.meshFileName &&
      ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
    ) {
      const meshPath = iterStoreResolveExistingMeshPathSync(
        this.realRoot,
        this.meshSubdir,
        modelDir,
        meta.meshFileName
      );
      if (meshPath) {
        try {
          const st = lstatSync(meshPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            const dataText = gunzipSync(readFileSync(meshPath)).toString('utf8');
            return { ...assembled, dataText, needsRerender: false };
          }
        } catch {
          // Corrupt gzip mesh -> heal below
        }
      }
      iterStoreUnlinkMeshFileSync(this.realRoot, this.meshSubdir, modelDir, meta.meshFileName);
      if (this.meshSubdir !== 'cache') {
        meta.hasCachedMesh = false;
        delete meta.meshFileName;
        meta.meshBytesDisk = 0;
        try {
          iterStoreWriteFileAtomic(
            this.realRoot,
            join(modelDir, 'manifest.json'),
            JSON.stringify(manifest, null, 2)
          );
        } catch {
          // Ignore manifest write failure during read recovery
        }
      }
    }

    return {
      ...assembled,
      summary: { ...assembled.summary, hasCachedMesh: false },
      dataText: undefined,
      needsRerender: true,
    };
  }

  /**
   * Non-blocking async iteration loader using async FS + promisified gunzip on hot MCP paths.
   */
  async getIterationAsync(
    modelKey: string,
    iterationId: string
  ): Promise<LoadedIterationRecord | null> {
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);

    const modelDir = await iterStoreAssertWithinRealRootAsync(
      this.realRoot,
      join(this.realRoot, modelKey)
    );
    const itemsDir = await iterStoreAssertWithinRealRootAsync(this.realRoot, join(modelDir, 'items'));
    const manifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);
    if (!manifest) return null;

    const meta = manifest.iterations.find((it) => it.id === iterationId);
    if (!meta || !ITERATION_SAFE_FILENAME_RE.test(meta.bundleFileName)) return null;

    const bundlePath = await iterStoreAssertWithinRealRootAsync(
      this.realRoot,
      join(itemsDir, meta.bundleFileName)
    );

    let latestOkId: string | undefined;
    for (let i = manifest.iterations.length - 1; i >= 0; i--) {
      if (manifest.iterations[i].status === 'ok') {
        latestOkId = manifest.iterations[i].id;
        break;
      }
    }
    const allowSourceFallback = meta.status === 'ok' && meta.id === latestOkId;

    let entryFile = meta.entryFile;
    let sourceCode = '';
    let files: WorkspaceFilePayload[] = [];
    let overrides: Record<string, ParameterValue> = {};
    let backend: RenderBackend = meta.backend;
    let rawParameters: CustomizerParameter[] | undefined;
    let rawParameterState: Record<string, ParameterValue> | undefined;
    let rawTriggeringPins: SpatialPin[] | undefined;
    let logs: LogEntry[] = [];
    let missingExternalFiles: ExternalIterationFileRef[] = [];

    try {
      const st = await lstat(bundlePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const rawJson = await iterStoreReadTextOrGzipAsync(bundlePath);
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      entryFile =
        typeof parsed.entryFile === 'string' && parsed.entryFile.trim().length > 0
          ? parsed.entryFile
          : meta.entryFile;
      const hydrated = await iterStoreResolveExternalFilesAsync({
        realRoot: this.realRoot,
        modelDir,
        itemsDir,
        iterationId: meta.id,
        entryFile,
        parsed,
        allowSourceFallback,
      });
      sourceCode = hydrated.sourceCode;
      files = hydrated.files;
      missingExternalFiles = hydrated.missingExternalFiles;
      overrides = iterStoreSanitizeOverrides(parsed.overrides);
      backend = parsed.backend === 'cgal' ? 'cgal' : meta.backend;
      rawParameters = Array.isArray(parsed.parameters)
        ? (parsed.parameters as CustomizerParameter[])
        : undefined;
      rawParameterState =
        parsed.parameterState &&
        typeof parsed.parameterState === 'object' &&
        !Array.isArray(parsed.parameterState)
          ? iterStoreSanitizeOverrides(parsed.parameterState)
          : undefined;
      rawTriggeringPins = Array.isArray(parsed.triggeringPins)
        ? sanitizePersistedPins(parsed.triggeringPins)
        : undefined;
      logs = iterStoreSanitizeLogs(parsed.logs);
    } catch {
      return null;
    }

    const baseSummary = await iterStoreMetaToSummaryAsync(
      this.realRoot,
      this.meshSubdir,
      modelDir,
      meta
    );
    const assembled = this.assembleLoadedRecord({
      meta,
      baseSummary,
      entryFile,
      sourceCode,
      files,
      overrides,
      backend,
      rawParameters,
      rawParameterState,
      rawTriggeringPins,
      logs,
      missingExternalFiles,
    });
    if (meta.status === 'error') {
      return { ...assembled, dataText: undefined, needsRerender: false };
    }

    if (
      meta.hasCachedMesh &&
      meta.meshFileName &&
      ITERATION_SAFE_FILENAME_RE.test(meta.meshFileName)
    ) {
      const meshPath = await iterStoreResolveExistingMeshPathAsync(
        this.realRoot,
        this.meshSubdir,
        modelDir,
        meta.meshFileName
      );
      if (meshPath) {
        try {
          const st = await lstat(meshPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            const compressed = await readFile(meshPath);
            const dataText = (await iterStoreGunzipAsync(compressed)).toString('utf8');
            return { ...assembled, dataText, needsRerender: false };
          }
        } catch {
          // Corrupt gzip mesh -> heal below
        }
      }
      await iterStoreUnlinkMeshFileAsync(this.realRoot, this.meshSubdir, modelDir, meta.meshFileName);
      if (this.meshSubdir !== 'cache') {
        const lockPath = join(modelDir, '.manifest.lock');
        try {
          await iterStoreAssertWithinRealRootAsync(this.realRoot, lockPath);
          await withAdvisoryFileLockAsync(lockPath, async () => {
            const freshManifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);
            if (!freshManifest) return;
            const freshMeta = freshManifest.iterations.find((it) => it.id === meta.id);
            if (!freshMeta) return;
            freshMeta.hasCachedMesh = false;
            delete freshMeta.meshFileName;
            freshMeta.meshBytesDisk = 0;
            await iterStoreWriteFileAtomicAsync(
              this.realRoot,
              join(modelDir, 'manifest.json'),
              JSON.stringify(freshManifest, null, 2)
            );
          });
        } catch {
          // Ignore manifest write failure during read recovery
        }
      }
    }

    return {
      ...assembled,
      summary: { ...assembled.summary, hasCachedMesh: false },
      dataText: undefined,
      needsRerender: true,
    };
  }

  private assembleLoadedRecord(params: {
    meta: StoredIterationMeta;
    baseSummary: IterationSummary;
    entryFile: string;
    sourceCode: string;
    files: WorkspaceFilePayload[];
    overrides: Record<string, ParameterValue>;
    backend: RenderBackend;
    rawParameters: CustomizerParameter[] | undefined;
    rawParameterState: Record<string, ParameterValue> | undefined;
    rawTriggeringPins: SpatialPin[] | undefined;
    logs: LogEntry[];
    missingExternalFiles: ExternalIterationFileRef[];
  }): Omit<LoadedIterationRecord, 'dataText' | 'needsRerender'> {
    const {
      meta,
      baseSummary,
      entryFile,
      sourceCode,
      files,
      overrides,
      backend,
      rawParameters,
      rawParameterState,
      rawTriggeringPins,
      logs,
      missingExternalFiles,
    } = params;
    const hasRecoverableMetadata = Boolean(
      rawParameterState ||
        rawParameters !== undefined ||
        sourceCode.trim().length > 0 ||
        Object.keys(overrides).length > 0
    );
    const parameterMetadataMissing =
      !hasRecoverableMetadata || (meta.parameterMetadataMissing === true && !hasRecoverableMetadata);
    const parameters =
      rawParameters && rawParameters.length > 0
        ? rawParameters
        : sourceCode.trim().length > 0
          ? parseCustomizerParameters(sourceCode)
          : (rawParameters ?? []);
    const parameterState =
      rawParameterState ?? buildIterationParameterSnapshot(parameters, overrides).parameterState;
    const triggeringPins =
      rawTriggeringPins && rawTriggeringPins.length > 0 ? rawTriggeringPins : undefined;
    const missingRefs = missingExternalFiles.length > 0 ? missingExternalFiles : undefined;
    const hydratedSummary: IterationSummary = {
      ...baseSummary,
      ...(parameterMetadataMissing
        ? { parameterMetadataMissing: true }
        : {
            parameterState: baseSummary.parameterState ?? parameterState,
            parameterCount: baseSummary.parameterCount ?? Object.keys(parameterState).length,
          }),
      ...(triggeringPins && baseSummary.triggeringPinCount === undefined
        ? { triggeringPinCount: triggeringPins.length }
        : {}),
    };

    return {
      summary: hydratedSummary,
      entryFile,
      sourceCode,
      files,
      overrides,
      backend,
      format: meta.format,
      parameters,
      parameterState,
      ...(parameterMetadataMissing ? { parameterMetadataMissing: true } : {}),
      ...(triggeringPins ? { triggeringPins } : {}),
      ...(missingRefs ? { missingExternalFiles: missingRefs } : {}),
      logs,
    };
  }

  cacheIterationMesh(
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
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);
    return cacheIterationMeshSyncImpl(this.getConfig(), modelKey, iterationId, mesh);
  }

  async cacheIterationMeshAsync(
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
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);
    return await cacheIterationMeshAsyncImpl(this.getConfig(), modelKey, iterationId, mesh);
  }

  clearModel(modelKey: string): boolean {
    const modelDir = this.getModelDir(modelKey);
    if (!existsSync(modelDir)) {
      return false;
    }
    const st = lstatSync(modelDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink inside iteration store: "${modelDir}"`);
    }
    rmSync(modelDir, { recursive: true, force: true });
    return true;
  }

  async clearModelAsync(modelKey: string): Promise<boolean> {
    this.assertModelKey(modelKey);
    const modelDir = await iterStoreAssertWithinRealRootAsync(
      this.realRoot,
      join(this.realRoot, modelKey)
    );
    try {
      const st = await lstat(modelDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to remove symlink inside iteration store: "${modelDir}"`);
      }
      if (!st.isDirectory()) {
        await rm(modelDir, { force: true });
        return true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return false;
      }
      throw err;
    }
    const lockPath = join(modelDir, '.manifest.lock');
    await iterStoreAssertWithinRealRootAsync(this.realRoot, lockPath);
    await withAdvisoryFileLockAsync(lockPath, async () => {
      let entries: Dirent[];
      try {
        entries = await readdir(modelDir, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries) {
        if (entry.name === '.manifest.lock' || entry.name === '.manifest.lock.reclaim') {
          continue;
        }
        const childPath = join(modelDir, entry.name);
        await iterStoreAssertWithinRealRootAsync(this.realRoot, childPath);
        await rm(childPath, { recursive: true, force: true });
      }
    });
    try {
      await rmdir(modelDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        throw err;
      }
    }
    return true;
  }

  savePins(modelKey: string, rawPins: unknown): SpatialPin[] {
    this.assertModelKey(modelKey);
    return iterStoreWritePinsSync(this.realRoot, modelKey, rawPins);
  }

  async savePinsAsync(modelKey: string, rawPins: unknown): Promise<SpatialPin[]> {
    this.assertModelKey(modelKey);
    const modelDir = await iterStoreAssertWithinRealRootAsync(
      this.realRoot,
      join(this.realRoot, modelKey)
    );
    const lockPath = join(modelDir, '.manifest.lock');
    await iterStoreAssertWithinRealRootAsync(this.realRoot, lockPath);
    return await withAdvisoryFileLockAsync(lockPath, async () => {
      return await iterStoreWritePinsAsync(this.realRoot, modelKey, rawPins);
    });
  }

  getPins(modelKey: string): SpatialPin[] {
    this.assertModelKey(modelKey);
    return iterStoreReadPinsSync(this.realRoot, modelKey).pins;
  }

  async getPinsAsync(modelKey: string): Promise<SpatialPin[]> {
    this.assertModelKey(modelKey);
    return (await iterStoreReadPinsAsync(this.realRoot, modelKey)).pins;
  }

  getDiffContext(
    modelKey: string,
    iterationIds: readonly string[],
    options?: {
      targetIterationId?: string;
      targetSourceCode?: string;
      targetLabel?: string;
      externalSources?: Record<string, { label: string; sourceCode: string }>;
      contextLines?: number;
      maxCharsPerDiff?: number;
    }
  ): IterationDiffContextItem[] {
    this.assertModelKey(modelKey);
    const manifest = iterStoreReadManifestSync(this.realRoot, modelKey);

    let resolvedTargetId = options?.targetIterationId?.trim() || '';
    let targetSource =
      typeof options?.targetSourceCode === 'string' ? options.targetSourceCode : undefined;
    let targetLabel = options?.targetLabel?.trim() || '';

    if (targetSource === undefined) {
      if (resolvedTargetId) {
        const externalTarget =
          options?.externalSources && Object.hasOwn(options.externalSources, resolvedTargetId)
            ? options.externalSources[resolvedTargetId]
            : undefined;
        if (externalTarget) {
          targetSource = externalTarget.sourceCode;
          targetLabel = targetLabel || externalTarget.label;
        } else if (isValidIterationId(resolvedTargetId)) {
          const loadedTarget = this.getIteration(modelKey, resolvedTargetId);
          if (loadedTarget) {
            targetSource = loadedTarget.sourceCode;
            targetLabel = targetLabel || loadedTarget.summary.label;
          }
        }
      } else if (manifest && manifest.iterations.length > 0) {
        const latestMeta = manifest.iterations[manifest.iterations.length - 1];
        const loadedLatest = this.getIteration(modelKey, latestMeta.id);
        if (loadedLatest) {
          resolvedTargetId = loadedLatest.summary.id;
          targetSource = loadedLatest.sourceCode;
          targetLabel = targetLabel || loadedLatest.summary.label;
        }
      }
    }

    if (targetSource === undefined) return [];
    if (!targetLabel) targetLabel = resolvedTargetId || 'latest';

    const seen = new Set<string>();
    const results: IterationDiffContextItem[] = [];

    for (const rawId of iterationIds) {
      const iterId = typeof rawId === 'string' ? rawId.trim() : '';
      if (!iterId || seen.has(iterId) || (resolvedTargetId && iterId === resolvedTargetId)) {
        continue;
      }
      seen.add(iterId);

      let fromSource: string | undefined;
      let fromLabel = iterId;

      if (options?.externalSources && Object.hasOwn(options.externalSources, iterId)) {
        const ext = options.externalSources[iterId];
        fromSource = ext.sourceCode;
        fromLabel = ext.label;
      } else if (isValidIterationId(iterId)) {
        const loaded = this.getIteration(modelKey, iterId);
        if (loaded) {
          fromSource = loaded.sourceCode;
          fromLabel = loaded.summary.label;
        }
      }

      if (fromSource === undefined) continue;

      const unifiedDiff = computeCompactUnifiedDiff(fromSource, targetSource, {
        fromLabel,
        toLabel: targetLabel,
        contextLines: options?.contextLines,
        maxChars: options?.maxCharsPerDiff,
      });
      if (!unifiedDiff) continue;

      results.push({
        iterationId: iterId,
        iterationLabel: fromLabel,
        targetIterationId: resolvedTargetId || targetLabel,
        targetLabel,
        unifiedDiff,
      });
    }

    return results;
  }

  async getDiffContextAsync(
    modelKey: string,
    iterationIds: readonly string[],
    options?: {
      targetIterationId?: string;
      targetSourceCode?: string;
      targetLabel?: string;
      externalSources?: Record<string, { label: string; sourceCode: string }>;
      contextLines?: number;
      maxCharsPerDiff?: number;
    }
  ): Promise<IterationDiffContextItem[]> {
    this.assertModelKey(modelKey);
    const manifest = await iterStoreReadManifestAsync(this.realRoot, modelKey);

    let resolvedTargetId = options?.targetIterationId?.trim() || '';
    let targetSource =
      typeof options?.targetSourceCode === 'string' ? options.targetSourceCode : undefined;
    let targetLabel = options?.targetLabel?.trim() || '';

    if (targetSource === undefined) {
      if (resolvedTargetId) {
        const externalTarget =
          options?.externalSources && Object.hasOwn(options.externalSources, resolvedTargetId)
            ? options.externalSources[resolvedTargetId]
            : undefined;
        if (externalTarget) {
          targetSource = externalTarget.sourceCode;
          targetLabel = targetLabel || externalTarget.label;
        } else if (isValidIterationId(resolvedTargetId)) {
          const loadedTarget = await this.getIterationAsync(modelKey, resolvedTargetId);
          if (loadedTarget) {
            targetSource = loadedTarget.sourceCode;
            targetLabel = targetLabel || loadedTarget.summary.label;
          }
        }
      } else if (manifest && manifest.iterations.length > 0) {
        const latestMeta = manifest.iterations[manifest.iterations.length - 1];
        const loadedLatest = await this.getIterationAsync(modelKey, latestMeta.id);
        if (loadedLatest) {
          resolvedTargetId = loadedLatest.summary.id;
          targetSource = loadedLatest.sourceCode;
          targetLabel = targetLabel || loadedLatest.summary.label;
        }
      }
    }

    if (targetSource === undefined) return [];
    if (!targetLabel) targetLabel = resolvedTargetId || 'latest';

    const seen = new Set<string>();
    const results: IterationDiffContextItem[] = [];

    for (const rawId of iterationIds) {
      const iterId = typeof rawId === 'string' ? rawId.trim() : '';
      if (!iterId || seen.has(iterId) || (resolvedTargetId && iterId === resolvedTargetId)) {
        continue;
      }
      seen.add(iterId);

      let fromSource: string | undefined;
      let fromLabel = iterId;

      if (options?.externalSources && Object.hasOwn(options.externalSources, iterId)) {
        const ext = options.externalSources[iterId];
        fromSource = ext.sourceCode;
        fromLabel = ext.label;
      } else if (isValidIterationId(iterId)) {
        const loaded = await this.getIterationAsync(modelKey, iterId);
        if (loaded) {
          fromSource = loaded.sourceCode;
          fromLabel = loaded.summary.label;
        }
      }

      if (fromSource === undefined) continue;

      const unifiedDiff = computeCompactUnifiedDiff(fromSource, targetSource, {
        fromLabel,
        toLabel: targetLabel,
        contextLines: options?.contextLines,
        maxChars: options?.maxCharsPerDiff,
      });
      if (!unifiedDiff) continue;

      results.push({
        iterationId: iterId,
        iterationLabel: fromLabel,
        targetIterationId: resolvedTargetId || targetLabel,
        targetLabel,
        unifiedDiff,
      });
    }

    return results;
  }

  getStandaloneEntries(
    modelKey: string,
    options?: {
      activeIds?: readonly string[];
      maxCount?: number;
      prependEntry?: StandaloneTimelineEntry;
    }
  ): StandaloneTimelineEntry[] {
    this.assertModelKey(modelKey);
    const summaries = this.listIterations(modelKey);
    const combined: Array<IterationSummary | StandaloneTimelineEntry> = options?.prependEntry
      ? [options.prependEntry, ...summaries]
      : [...summaries];

    const selected = selectStandaloneTimelineEntries(combined, options?.activeIds, options?.maxCount);
    const hydrated: StandaloneTimelineEntry[] = [];

    for (const item of selected) {
      if (options?.prependEntry && item.id === options.prependEntry.id) {
        hydrated.push({ ...options.prependEntry });
        continue;
      }
      if (!isValidIterationId(item.id)) {
        hydrated.push({ ...item });
        continue;
      }
      const loaded = this.getIteration(modelKey, item.id);
      if (!loaded) {
        hydrated.push({ ...item });
        continue;
      }
      hydrated.push({
        ...loaded.summary,
        ...(loaded.dataText !== undefined ? { dataText: loaded.dataText } : {}),
        sourceCode: loaded.sourceCode,
        logs: loaded.logs,
      });
    }

    return hydrated;
  }

  getDiskUsageBytes(): number {
    let total = 0;
    let entries: Dirent[];
    try {
      entries = readdirSync(this.realRoot, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isValidModelKey(entry.name)) {
        continue;
      }
      total += iterStoreMeasureDirBytes(this.realRoot, join(this.realRoot, entry.name));
    }
    return total;
  }

  async cacheExternalIterationFilesAsync(
    modelKey: string,
    iterationId: string,
    files: WorkspaceFilePayload[]
  ): Promise<void> {
    if (files.length === 0) return;
    this.assertModelKey(modelKey);
    this.assertIterationId(iterationId);
    const modelDir = this.getModelDir(modelKey);
    const itemsDir = this.getItemsDir(modelDir);
    await iterStoreWriteExternalFilesAsync(
      this.realRoot,
      this.getIterationFilesDir(itemsDir, iterationId),
      files,
      false
    );
  }

  async migrateModelFromLegacyStoreAsync(
    legacyStore: IterationStore,
    modelKey: string
  ): Promise<boolean> {
    this.assertModelKey(modelKey);
    return await migrateModelFromLegacyStoreImpl(
      this.getConfig(),
      legacyStore.getConfig(),
      modelKey
    );
  }
}
