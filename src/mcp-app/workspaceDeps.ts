// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  extractDependencies,
  extractOpenScadTopLevelSymbols,
  normalizeVirtualPath,
} from '../shared/openscadParser.ts';
import type { WorkspaceFilePayload } from '../shared/protocol.ts';
import { defaultServerLogger, type ServerLogger } from './logger.ts';
import {
  PATH_SEC_TEXT_EXTENSIONS,
  collectLocalFileBundle,
  isWithinRealRootAsync,
  type CollectLocalFileBundleOptions,
  type LocalFileBundle,
} from './pathSecurity.ts';

const wdepsExecFileAsync = promisify(execFile);

export const MAX_EXTERNAL_LIB_FILES = 500;
export const MAX_EXTERNAL_LIB_SINGLE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_EXTERNAL_LIB_TOTAL_BYTES = 24 * 1024 * 1024; // 24 MiB
export const MAX_PROJECT_FONT_FILES = 16;
export const MAX_PROJECT_FONT_SINGLE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_PROJECT_FONT_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const WDEPS_GIT_ROOT_CACHE_MAX = 64;
const WDEPS_GIT_ROOT_CACHE_TTL_MS = 30_000;
const WDEPS_LIB_CACHE_MAX_ENTRIES = 512;
const WDEPS_LIB_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const WDEPS_MAX_DISCOVERY_FILES_PER_LIB = 400;
const WDEPS_MAX_DISCOVERY_SCAN_DEPTH = 4;
const WDEPS_ALLOWED_LIB_EXTENSIONS = new Set([
  '.scad',
  '.stl',
  '.off',
  '.3mf',
  '.obj',
  '.svg',
  '.dxf',
  '.dat',
  '.csv',
  '.txt',
  '.png',
  '.csg',
  '.amf',
]);
const WDEPS_FORBIDDEN_OS_ROOTS = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/system',
  '/windows',
];

export type LibraryRootSource = 'env' | 'config' | 'plugin_data' | 'workspace' | 'os_default';

export interface DiscoveredLibraryRoot {
  path: string;
  source: LibraryRootSource;
}

export interface WorkspaceProjectBundle extends LocalFileBundle {
  libraryFiles: WorkspaceFilePayload[];
  projectFonts: WorkspaceFilePayload[];
  libraryRootsUsed: string[];
  warnings: string[];
}

export interface ExternalLibraryCollectionResult {
  libraryFiles: WorkspaceFilePayload[];
  libraryRootsUsed: string[];
  warnings: string[];
  totalBytes: number;
}

export interface DiscoveredLibraryInfo {
  name: string;
  root: string;
  source: LibraryRootSource;
  entryFiles: string[];
  scadFileCount: number;
}

export interface DiscoveredLibrarySymbol {
  library: string;
  kind: 'module' | 'function';
  name: string;
  signature: string;
  file: string;
  line: number;
}

export interface ListOpenScadLibrariesResult {
  ok: true;
  searchRoots: DiscoveredLibraryRoot[];
  libraries: DiscoveredLibraryInfo[];
  symbols: DiscoveredLibrarySymbol[];
  truncatedSymbols: boolean;
  durationMs: number;
}

interface CachedGitTopEntry {
  gitTop: string | null;
  expiresAt: number;
}

interface CachedLibFileEntry {
  mtimeMs: number;
  size: number;
  encoding: 'utf8' | 'base64';
  content: string;
  byteSize: number;
}

const wdepsGitRootCache = new Map<string, CachedGitTopEntry>();
const wdepsLibFileCache = new Map<string, CachedLibFileEntry>();
let wdepsLibFileCacheBytes = 0;

export function clearWorkspaceDepsCaches(): void {
  wdepsGitRootCache.clear();
  wdepsLibFileCache.clear();
  wdepsLibFileCacheBytes = 0;
}

function wdepsIsTextAssetPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  for (const ext of PATH_SEC_TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

function wdepsGetCachedLibFile(realPath: string, mtimeMs: number, size: number): CachedLibFileEntry | null {
  const existing = wdepsLibFileCache.get(realPath);
  if (!existing || existing.mtimeMs !== mtimeMs || existing.size !== size) {
    return null;
  }
  wdepsLibFileCache.delete(realPath);
  wdepsLibFileCache.set(realPath, existing);
  return existing;
}

function wdepsSetCachedLibFile(realPath: string, entry: CachedLibFileEntry): void {
  if (entry.byteSize > MAX_EXTERNAL_LIB_SINGLE_BYTES) {
    return;
  }
  const prev = wdepsLibFileCache.get(realPath);
  if (prev) {
    wdepsLibFileCacheBytes -= prev.byteSize;
    wdepsLibFileCache.delete(realPath);
  }
  while (
    wdepsLibFileCache.size > 0 &&
    (wdepsLibFileCache.size >= WDEPS_LIB_CACHE_MAX_ENTRIES ||
      wdepsLibFileCacheBytes + entry.byteSize > WDEPS_LIB_CACHE_MAX_BYTES)
  ) {
    const oldestKey = wdepsLibFileCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = wdepsLibFileCache.get(oldestKey)!;
    wdepsLibFileCache.delete(oldestKey);
    wdepsLibFileCacheBytes -= oldest.byteSize;
  }
  wdepsLibFileCache.set(realPath, entry);
  wdepsLibFileCacheBytes += entry.byteSize;
}

async function wdepsReadLibFileCached(
  realPath: string,
  fileStat: { mtimeMs: number; size: number }
): Promise<{ content: string; encoding: 'utf8' | 'base64' }> {
  const cached = wdepsGetCachedLibFile(realPath, fileStat.mtimeMs, fileStat.size);
  if (cached) {
    return { content: cached.content, encoding: cached.encoding };
  }
  const isText = wdepsIsTextAssetPath(realPath);
  let content: string;
  let encoding: 'utf8' | 'base64';
  if (isText) {
    content = await readFile(realPath, 'utf8');
    encoding = 'utf8';
  } else {
    const bin = await readFile(realPath);
    content = bin.toString('base64');
    encoding = 'base64';
  }
  wdepsSetCachedLibFile(realPath, {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    encoding,
    content,
    byteSize: Buffer.byteLength(content, 'utf8'),
  });
  return { content, encoding };
}

/**
 * Resolves the canonical Git repository top-level directory containing `dirPath` using a
 * bounded TTL cache so repeated renders do not spawn redundant `git` subprocesses.
 */
export async function resolveCachedGitTopLevelAsync(
  dirPath: string,
  timeoutMs = 3000
): Promise<string | null> {
  const key = resolve(dirPath);
  const now = Date.now();
  const cached = wdepsGitRootCache.get(key);
  if (cached && cached.expiresAt > now) {
    wdepsGitRootCache.delete(key);
    wdepsGitRootCache.set(key, cached);
    return cached.gitTop;
  }

  let gitTop: string | null = null;
  try {
    const { stdout } = await wdepsExecFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: key,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const trimmed = stdout.trim();
    if (trimmed) {
      gitTop = await realpath(trimmed);
    }
  } catch (err) {
    defaultServerLogger.debug('Directory is not inside a Git repository', {
      component: 'workspaceDeps',
      dir: key,
      error: err,
    });
  }

  wdepsGitRootCache.delete(key);
  wdepsGitRootCache.set(key, { gitTop, expiresAt: now + WDEPS_GIT_ROOT_CACHE_TTL_MS });
  while (wdepsGitRootCache.size > WDEPS_GIT_ROOT_CACHE_MAX) {
    const oldestKey = wdepsGitRootCache.keys().next().value;
    if (!oldestKey) break;
    wdepsGitRootCache.delete(oldestKey);
  }
  return gitTop;
}

/**
 * Resolves the canonical workspace root enclosing `realEntryFile`:
 *   1. `OPENSCAD_WORKSPACE_ROOT` (only if it exists and encloses `realEntryFile`)
 *   2. Cached `git rev-parse --show-toplevel` (only if it encloses `realEntryFile`)
 *   3. `dirname(realEntryFile)`
 */
export async function resolveWorkspaceRootAsync(
  realEntryFile: string,
  options: {
    envWorkspaceRoot?: string;
    gitTimeoutMs?: number;
  } = {}
): Promise<string> {
  const canonicalEntry = await realpath(resolve(realEntryFile));
  const entryDir = dirname(canonicalEntry);

  const envRootRaw = (options.envWorkspaceRoot ?? process.env.OPENSCAD_WORKSPACE_ROOT ?? '').trim();
  if (envRootRaw) {
    try {
      const realEnvRoot = await realpath(resolve(envRootRaw));
      if (await isWithinRealRootAsync(realEnvRoot, canonicalEntry)) {
        return realEnvRoot;
      }
    } catch (err) {
      defaultServerLogger.debug('Ignoring unusable OPENSCAD_WORKSPACE_ROOT', {
        component: 'workspaceDeps',
        error: err,
      });
    }
  }

  const gitTop = await resolveCachedGitTopLevelAsync(entryDir, options.gitTimeoutMs ?? 3000);
  if (gitTop && (await isWithinRealRootAsync(gitTop, canonicalEntry))) {
    return gitTop;
  }

  return entryDir;
}

/**
 * Auto-discovers project-local `.ttf` / `.otf` fonts under `<workspaceRoot>/fonts/`
 * (and `<entryDir>/fonts/` when distinct), strictly enforcing `realpath` containment
 * inside `workspaceRoot`.
 */
export async function collectProjectFontsAsync(
  workspaceRoot: string,
  entryDir?: string
): Promise<WorkspaceFilePayload[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(resolve(workspaceRoot));
  } catch (err) {
    defaultServerLogger.debug('Skipping unreadable workspaceRoot for project fonts', {
      component: 'workspaceDeps',
      error: err,
    });
    return [];
  }

  const fontDirs = [join(realRoot, 'fonts')];
  if (entryDir) {
    const candidateEntryFonts = join(resolve(entryDir), 'fonts');
    if (candidateEntryFonts !== fontDirs[0]) {
      fontDirs.push(candidateEntryFonts);
    }
  }

  const fonts: WorkspaceFilePayload[] = [];
  const seenRealPaths = new Set<string>();
  const seenVirtualNames = new Set<string>();
  let totalBytes = 0;

  for (const dir of fontDirs) {
    if (fonts.length >= MAX_PROJECT_FONT_FILES) {
      break;
    }
    let dirEntries;
    try {
      dirEntries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of dirEntries) {
      if (fonts.length >= MAX_PROJECT_FONT_FILES) {
        break;
      }
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) {
        continue;
      }
      const full = join(dir, entry.name);
      const contained = await isWithinRealRootAsync(realRoot, full);
      if (!contained || seenRealPaths.has(contained.realPath)) {
        continue;
      }
      let fStat;
      try {
        fStat = await stat(contained.realPath);
      } catch {
        continue;
      }
      if (!fStat.isFile()) {
        continue;
      }
      if (
        fStat.size > MAX_PROJECT_FONT_SINGLE_BYTES ||
        totalBytes + fStat.size > MAX_PROJECT_FONT_TOTAL_BYTES
      ) {
        continue;
      }
      const safeRel = normalizeVirtualPath(contained.relPath);
      if (!safeRel || seenVirtualNames.has(safeRel)) {
        continue;
      }
      try {
        const bytes = await readFile(contained.realPath);
        seenRealPaths.add(contained.realPath);
        seenVirtualNames.add(safeRel);
        totalBytes += bytes.byteLength;
        fonts.push({
          path: safeRel,
          content: bytes.toString('base64'),
          encoding: 'base64',
        });
      } catch (err) {
        defaultServerLogger.debug('Skipped unreadable project font file', {
          component: 'workspaceDeps',
          file: safeRel,
          error: err,
        });
      }
    }
  }

  return fonts;
}

const WDEPS_EXACT_FORBIDDEN_DIRS = new Set([
  '/tmp',
  '/private/tmp',
  '/var',
  '/private/var',
  '/private/var/folders',
  '/home',
  '/users',
]);
const WDEPS_SENSITIVE_HOME_SUBDIRS = ['/.ssh', '/.aws', '/.gnupg', '/.config', '/.kube'];
const WDEPS_MAX_LIBS_CONFIG_BYTES = 64 * 1024;

function wdepsIsForbiddenLibraryRoot(realDir: string): boolean {
  if (dirname(realDir) === realDir) {
    return true;
  }
  const normalized = realDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (
    normalized === '/usr/share/openscad' ||
    normalized.startsWith('/usr/share/openscad/') ||
    normalized === '/usr/local/share/openscad' ||
    normalized.startsWith('/usr/local/share/openscad/')
  ) {
    return false;
  }
  if (WDEPS_EXACT_FORBIDDEN_DIRS.has(normalized) || /^[a-z]:\/users$/.test(normalized)) {
    return true;
  }
  if (normalized === '/root' || normalized.startsWith('/root/')) {
    return true;
  }
  for (const forbidden of WDEPS_FORBIDDEN_OS_ROOTS) {
    if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
      return true;
    }
  }
  // Reject bare Windows drive system directories (e.g. C:/Windows, C:/ProgramData)
  if (/^[a-z]:\/(?:windows|programdata)(?:\/|$)/.test(normalized)) {
    return true;
  }
  const home = homedir();
  if (home) {
    const normHome = home.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (normalized === normHome) {
      return true;
    }
    for (const sub of WDEPS_SENSITIVE_HOME_SUBDIRS) {
      const sensitivePrefix = `${normHome}${sub}`;
      if (normalized === sensitivePrefix || normalized.startsWith(`${sensitivePrefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

function wdepsIsAllowedLibraryFileExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return WDEPS_ALLOWED_LIB_EXTENSIONS.has(ext);
}

async function wdepsReadWorkspaceLibsConfig(
  workspaceRoot: string,
  logger: ServerLogger
): Promise<string[]> {
  const cfgPath = join(workspaceRoot, '.openscad-libs.json');
  let rawText: string;
  try {
    const st = await lstat(cfgPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      logger.warn('Ignoring non-regular or symlinked .openscad-libs.json', {
        component: 'workspaceDeps',
        file: cfgPath,
      });
      return [];
    }
    if (st.size > WDEPS_MAX_LIBS_CONFIG_BYTES) {
      logger.warn('Ignoring oversized .openscad-libs.json configuration', {
        component: 'workspaceDeps',
        file: cfgPath,
        size: st.size,
      });
      return [];
    }
    rawText = await readFile(cfgPath, 'utf8');
  } catch {
    return [];
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    let rawList: unknown[] = [];
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.paths)) rawList = rec.paths;
      else if (Array.isArray(rec.libraries)) rawList = rec.libraries;
      else if (Array.isArray(rec.roots)) rawList = rec.roots;
    }
    const resolved: string[] = [];
    for (const item of rawList) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const trimmed = item.trim();
      const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceRoot, trimmed);
      const contained = await isWithinRealRootAsync(workspaceRoot, candidate);
      if (!contained) {
        logger.warn('Ignoring .openscad-libs.json path outside workspace root', {
          component: 'workspaceDeps',
          file: cfgPath,
          entry: trimmed,
        });
        continue;
      }
      resolved.push(contained.realPath);
    }
    return resolved;
  } catch (err) {
    logger.warn('Ignoring invalid .openscad-libs.json configuration', {
      component: 'workspaceDeps',
      file: cfgPath,
      error: err,
    });
    return [];
  }
}

/**
 * Discovers existing, readable OpenSCAD library root directories with zero required config:
 *   1. `OPENSCADPATH` environment variable
 *   2. Workspace `.openscad-libs.json` (optional, confined within workspace root)
 *   3. `${PLUGIN_DATA}/libraries`
 *   4. Workspace `libraries/` and `vendor/` (strictly confined within workspace root)
 *   5. Standard OS OpenSCAD library paths
 */
export async function discoverLibraryRootsAsync(
  workspaceRoot?: string,
  options: {
    envOpenScadPath?: string;
    pluginDataDir?: string;
    includeOsDefaults?: boolean;
    logger?: ServerLogger;
  } = {}
): Promise<DiscoveredLibraryRoot[]> {
  const logger = options.logger ?? defaultServerLogger;
  const candidates: Array<{ rawPath: string; source: LibraryRootSource }> = [];

  // 1. OPENSCADPATH environment variable
  const envOpenScadPath = options.envOpenScadPath ?? process.env.OPENSCADPATH ?? '';
  if (envOpenScadPath.trim()) {
    for (const segment of envOpenScadPath.split(delimiter)) {
      const cleaned = segment.trim();
      if (cleaned) {
        candidates.push({ rawPath: cleaned, source: 'env' });
      }
    }
  }

  // 2. Optional workspace .openscad-libs.json (strictly confined inside canonicalWorkspace)
  let canonicalWorkspace: string | undefined;
  if (workspaceRoot) {
    try {
      canonicalWorkspace = await realpath(resolve(workspaceRoot));
    } catch {
      canonicalWorkspace = resolve(workspaceRoot);
    }
    const cfgPaths = await wdepsReadWorkspaceLibsConfig(canonicalWorkspace, logger);
    for (const p of cfgPaths) {
      candidates.push({ rawPath: p, source: 'config' });
    }
  }

  // 3. ${PLUGIN_DATA}/libraries
  const pluginData = (options.pluginDataDir ?? process.env.PLUGIN_DATA ?? '').trim();
  if (pluginData) {
    candidates.push({ rawPath: join(pluginData, 'libraries'), source: 'plugin_data' });
  }

  // 4. Workspace libraries/ and vendor/ (strictly confined inside canonicalWorkspace)
  if (canonicalWorkspace) {
    candidates.push({ rawPath: join(canonicalWorkspace, 'libraries'), source: 'workspace' });
    candidates.push({ rawPath: join(canonicalWorkspace, 'vendor'), source: 'workspace' });
  }

  // 5. Standard OS OpenSCAD library directories
  if (options.includeOsDefaults !== false) {
    const home = homedir();
    const xdgDataHome = (process.env.XDG_DATA_HOME ?? '').trim();
    if (xdgDataHome) {
      candidates.push({ rawPath: join(xdgDataHome, 'OpenSCAD', 'libraries'), source: 'os_default' });
    }
    if (home) {
      candidates.push({
        rawPath: join(home, '.local', 'share', 'OpenSCAD', 'libraries'),
        source: 'os_default',
      });
      candidates.push({
        rawPath: join(home, 'Documents', 'OpenSCAD', 'libraries'),
        source: 'os_default',
      });
    }
    const userProfile = (process.env.USERPROFILE ?? '').trim();
    if (userProfile && userProfile !== home) {
      candidates.push({
        rawPath: join(userProfile, 'Documents', 'OpenSCAD', 'libraries'),
        source: 'os_default',
      });
    }
  }

  const discovered: DiscoveredLibraryRoot[] = [];
  const seenRealRoots = new Set<string>();
  for (const cand of candidates) {
    try {
      const resolvedRaw = resolve(cand.rawPath);
      const realDir = await realpath(resolvedRaw);
      if (cand.source === 'workspace' && canonicalWorkspace) {
        const contained = await isWithinRealRootAsync(canonicalWorkspace, realDir);
        if (!contained) {
          logger.warn('Ignoring workspace library directory escaping workspace root', {
            component: 'workspaceDeps',
            source: cand.source,
            path: resolvedRaw,
          });
          continue;
        }
      }
      if (seenRealRoots.has(realDir)) {
        continue;
      }
      if (wdepsIsForbiddenLibraryRoot(realDir)) {
        logger.warn('Ignoring forbidden filesystem or OS system library root', {
          component: 'workspaceDeps',
          source: cand.source,
          path: realDir,
        });
        continue;
      }
      const st = await stat(realDir);
      if (!st.isDirectory()) {
        continue;
      }
      seenRealRoots.add(realDir);
      discovered.push({ path: realDir, source: cand.source });
    } catch {
      // Directory does not exist or is inaccessible; skip silently
    }
  }

  return discovered;
}

/**
 * Lazily walks only transitively referenced external library files across discovered
 * `OPENSCADPATH` roots while enforcing per-root `realpath` containment and file/byte budgets.
 */
export async function collectExternalLibraryFilesAsync(
  seedFiles: readonly WorkspaceFilePayload[],
  workspaceRoot?: string,
  options: {
    roots?: readonly DiscoveredLibraryRoot[];
    envOpenScadPath?: string;
    pluginDataDir?: string;
    includeOsDefaults?: boolean;
    maxFiles?: number;
    maxSingleFileBytes?: number;
    maxTotalBytes?: number;
    logger?: ServerLogger;
  } = {}
): Promise<ExternalLibraryCollectionResult> {
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? MAX_EXTERNAL_LIB_FILES));
  const maxSingleFileBytes = Math.max(
    1,
    Math.floor(options.maxSingleFileBytes ?? MAX_EXTERNAL_LIB_SINGLE_BYTES)
  );
  const maxTotalBytes = Math.max(
    maxSingleFileBytes,
    Math.floor(options.maxTotalBytes ?? MAX_EXTERNAL_LIB_TOTAL_BYTES)
  );

  // Pass 1: collect all local workspace virtual paths before checking external references
  const localPaths = new Set<string>();
  for (const file of seedFiles) {
    const normPath = normalizeVirtualPath(file.path);
    if (normPath) {
      localPaths.add(normPath);
    }
  }

  // Pass 2: collect initial external dependency references from all text .scad workspace files
  const initialRefs: string[] = [];
  const seenInitialRefs = new Set<string>();

  for (const file of seedFiles) {
    const normPath = normalizeVirtualPath(file.path);
    if (file.encoding === 'utf8' && file.path.toLowerCase().endsWith('.scad')) {
      for (const dep of extractDependencies(file.content)) {
        const cleanRef = dep.path.trim().replace(/\\/g, '/');
        if (!cleanRef) continue;
        // Skip refs that resolve directly to an already-bundled local workspace file
        const parentDir = normPath && normPath.includes('/') ? normPath.slice(0, normPath.lastIndexOf('/')) : '';
        const relFromCurr = normalizeVirtualPath(parentDir ? `${parentDir}/${cleanRef}` : cleanRef);
        const relFromRoot = normalizeVirtualPath(cleanRef);
        if ((relFromCurr && localPaths.has(relFromCurr)) || (relFromRoot && localPaths.has(relFromRoot))) {
          continue;
        }
        if (!seenInitialRefs.has(cleanRef)) {
          seenInitialRefs.add(cleanRef);
          initialRefs.push(cleanRef);
        }
      }
    }
  }

  if (initialRefs.length === 0) {
    return { libraryFiles: [], libraryRootsUsed: [], warnings: [], totalBytes: 0 };
  }

  const rawRoots =
    options.roots ??
    (await discoverLibraryRootsAsync(workspaceRoot, {
      envOpenScadPath: options.envOpenScadPath,
      pluginDataDir: options.pluginDataDir,
      includeOsDefaults: options.includeOsDefaults,
      logger: options.logger,
    }));
  const roots: DiscoveredLibraryRoot[] = [];
  for (const r of rawRoots) {
    try {
      const realRoot = await realpath(resolve(r.path));
      if (!wdepsIsForbiddenLibraryRoot(realRoot)) {
        roots.push({ path: realRoot, source: r.source });
      }
    } catch {
      // Unresolvable caller-supplied root; skip safely
    }
  }

  if (roots.length === 0) {
    return { libraryFiles: [], libraryRootsUsed: [], warnings: [], totalBytes: 0 };
  }

  interface LibQueueItem {
    realPath: string;
    rootPath: string;
    virtualPath: string;
  }

  const queue: LibQueueItem[] = [];
  const visitedVirtualPaths = new Set<string>();
  const visitedRealPaths = new Set<string>();
  const rootsUsed = new Set<string>();
  const libraryFiles: WorkspaceFilePayload[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  const tryResolveInRoots = async (
    rawRef: string,
    preferRoot?: { rootPath: string; currFileDir: string }
  ): Promise<LibQueueItem | null> => {
    const cleanRef = rawRef.trim().replace(/\\/g, '/');
    if (!cleanRef || !wdepsIsAllowedLibraryFileExtension(cleanRef)) return null;

    // 1. Prefer relative to current library file inside its own root
    if (preferRoot) {
      const localCandidates = [
        resolve(preferRoot.currFileDir, cleanRef),
        resolve(preferRoot.rootPath, cleanRef),
      ];
      for (const candidate of localCandidates) {
        const contained = await isWithinRealRootAsync(preferRoot.rootPath, candidate);
        if (!contained || !wdepsIsAllowedLibraryFileExtension(contained.realPath)) continue;
        try {
          const st = await stat(contained.realPath);
          if (st.isFile()) {
            const vPath = normalizeVirtualPath(contained.relPath);
            if (vPath) {
              return { realPath: contained.realPath, rootPath: preferRoot.rootPath, virtualPath: vPath };
            }
          }
        } catch {
          // Candidate missing in preferred root
        }
      }
    }

    // 2. Search across all discovered OPENSCADPATH roots in priority order
    for (const root of roots) {
      const candidate = resolve(root.path, cleanRef);
      const contained = await isWithinRealRootAsync(root.path, candidate);
      if (!contained || !wdepsIsAllowedLibraryFileExtension(contained.realPath)) continue;
      try {
        const st = await stat(contained.realPath);
        if (st.isFile()) {
          const vPath = normalizeVirtualPath(contained.relPath);
          if (vPath) {
            return { realPath: contained.realPath, rootPath: root.path, virtualPath: vPath };
          }
        }
      } catch {
        // Candidate not present in this root
      }
    }

    return null;
  };

  for (const ref of initialRefs) {
    const resolved = await tryResolveInRoots(ref);
    if (resolved && !visitedVirtualPaths.has(resolved.virtualPath)) {
      queue.push(resolved);
    }
  }

  while (queue.length > 0) {
    if (libraryFiles.length >= maxFiles) {
      warnings.push(
        `External OpenSCAD library mount reached the ${maxFiles}-file cap; remaining transitive files were skipped.`
      );
      break;
    }

    const item = queue.shift()!;
    if (visitedVirtualPaths.has(item.virtualPath) || visitedRealPaths.has(item.realPath)) {
      continue;
    }

    let fStat;
    try {
      fStat = await stat(item.realPath);
    } catch {
      continue;
    }
    if (!fStat.isFile()) {
      continue;
    }

    if (fStat.size > maxSingleFileBytes) {
      warnings.push(
        `Skipped external library file "${item.virtualPath}" (${fStat.size} bytes exceeds ${maxSingleFileBytes}-byte cap).`
      );
      continue;
    }
    if (totalBytes + fStat.size > maxTotalBytes) {
      warnings.push(
        `External OpenSCAD library mount reached the ${maxTotalBytes}-byte budget while reading "${item.virtualPath}".`
      );
      break;
    }

    let loaded: { content: string; encoding: 'utf8' | 'base64' };
    try {
      loaded = await wdepsReadLibFileCached(item.realPath, fStat);
    } catch (err) {
      (options.logger ?? defaultServerLogger).debug('Skipped unreadable library file', {
        component: 'workspaceDeps',
        file: item.virtualPath,
        error: err,
      });
      continue;
    }

    visitedVirtualPaths.add(item.virtualPath);
    visitedRealPaths.add(item.realPath);
    rootsUsed.add(item.rootPath);
    totalBytes += fStat.size;
    libraryFiles.push({
      path: item.virtualPath,
      content: loaded.content,
      encoding: loaded.encoding,
    });

    if (loaded.encoding === 'utf8' && item.virtualPath.toLowerCase().endsWith('.scad')) {
      for (const dep of extractDependencies(loaded.content)) {
        const nextItem = await tryResolveInRoots(dep.path, {
          rootPath: item.rootPath,
          currFileDir: dirname(item.realPath),
        });
        if (
          nextItem &&
          !visitedVirtualPaths.has(nextItem.virtualPath) &&
          !visitedRealPaths.has(nextItem.realPath)
        ) {
          queue.push(nextItem);
        }
      }
    }
  }

  return {
    libraryFiles,
    libraryRootsUsed: Array.from(rootsUsed),
    warnings,
    totalBytes,
  };
}

/**
 * Resolves workspace/Git root containment, collects all local workspace dependencies,
 * lazily mounts transitively referenced external libraries (`OPENSCADPATH`), and
 * auto-discovers project-local `fonts/*.{ttf,otf}`.
 */
export async function collectWorkspaceProjectBundleAsync(
  entryFilePath: string,
  options: CollectLocalFileBundleOptions & {
    envWorkspaceRoot?: string;
    envOpenScadPath?: string;
    pluginDataDir?: string;
    includeOsDefaults?: boolean;
    logger?: ServerLogger;
  } = {}
): Promise<WorkspaceProjectBundle> {
  const resolvedEntry = resolve(entryFilePath);
  const workspaceRoot =
    options.workspaceRoot ??
    (await resolveWorkspaceRootAsync(resolvedEntry, {
      envWorkspaceRoot: options.envWorkspaceRoot,
    }).catch(() => dirname(resolvedEntry)));

  const localBundle = await collectLocalFileBundle(resolvedEntry, {
    ...options,
    workspaceRoot,
  });

  const [extLibs, projectFonts] = await Promise.all([
    collectExternalLibraryFilesAsync(localBundle.files, localBundle.workspaceRoot, {
      envOpenScadPath: options.envOpenScadPath,
      pluginDataDir: options.pluginDataDir,
      includeOsDefaults: options.includeOsDefaults,
      logger: options.logger,
    }),
    collectProjectFontsAsync(localBundle.workspaceRoot, dirname(localBundle.absEntry)),
  ]);

  return {
    ...localBundle,
    libraryFiles: extLibs.libraryFiles,
    projectFonts,
    libraryRootsUsed: extLibs.libraryRootsUsed,
    warnings: extLibs.warnings,
  };
}

async function wdepsCollectScadFilesUnderRoot(
  rootDir: string,
  subDir: string,
  maxFiles: number
): Promise<string[]> {
  const results: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: subDir, depth: 0 }];
  const visitedDirs = new Set<string>();

  while (queue.length > 0 && results.length < maxFiles) {
    const { dir, depth } = queue.shift()!;
    let realDir: string;
    try {
      realDir = await realpath(dir);
    } catch {
      continue;
    }
    if (visitedDirs.has(realDir)) {
      continue;
    }
    const containedDir = await isWithinRealRootAsync(rootDir, realDir);
    if (!containedDir && realDir !== rootDir) {
      continue;
    }
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = await readdir(realDir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith('.')) continue;
      const full = join(realDir, entry.name);
      if (entry.isDirectory()) {
        if (depth < WDEPS_MAX_DISCOVERY_SCAN_DEPTH) {
          queue.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.name.toLowerCase().endsWith('.scad')) {
        const contained = await isWithinRealRootAsync(rootDir, full);
        if (contained) {
          results.push(contained.relPath);
        }
      }
    }
  }

  return results;
}

function wdepsPrioritizeEntryFiles(libName: string, relPaths: string[]): string[] {
  const lowerLib = libName.toLowerCase();
  const score = (p: string): number => {
    const depth = p.split('/').length;
    const base = basename(p).toLowerCase();
    if (depth === 2 && base === 'std.scad') return 0;
    if (depth === 2 && base === `${lowerLib}.scad`) return 1;
    if (depth === 2 && (base === 'init.scad' || base === 'main.scad' || base === 'all.scad')) return 2;
    if (depth === 2) return 3;
    return 10 + depth;
  };
  return [...relPaths].sort((a, b) => score(a) - score(b) || a.localeCompare(b));
}

/**
 * Discovers installed OpenSCAD libraries across all search roots and optionally scans
 * top-level `module` and `function` declarations with exact `file:line` references.
 */
export async function listOpenScadLibrariesAsync(params: {
  workspacePath?: string;
  library?: string;
  query?: string;
  includeSymbols?: boolean;
  maxSymbols?: number;
  envOpenScadPath?: string;
  pluginDataDir?: string;
  includeOsDefaults?: boolean;
  logger?: ServerLogger;
} = {}): Promise<ListOpenScadLibrariesResult> {
  const startedAt = performance.now();
  const maxSymbols = Math.max(1, Math.min(500, Math.floor(params.maxSymbols ?? 100)));
  const libraryFilter = params.library?.trim().toLowerCase() || '';
  const queryFilter = params.query?.trim().toLowerCase() || '';
  const shouldScanSymbols =
    params.includeSymbols ?? Boolean(libraryFilter || queryFilter);

  let workspaceRoot: string | undefined;
  if (params.workspacePath?.trim()) {
    const resolvedInput = resolve(params.workspacePath.trim());
    try {
      const st = await stat(resolvedInput);
      if (st.isFile()) {
        workspaceRoot = await resolveWorkspaceRootAsync(resolvedInput);
      } else if (st.isDirectory()) {
        const gitTop = await resolveCachedGitTopLevelAsync(resolvedInput);
        workspaceRoot = gitTop ?? (await realpath(resolvedInput));
      }
    } catch {
      workspaceRoot = undefined;
    }
  } else if (process.env.OPENSCAD_WORKSPACE_ROOT?.trim()) {
    workspaceRoot = resolve(process.env.OPENSCAD_WORKSPACE_ROOT.trim());
  }

  const searchRoots = await discoverLibraryRootsAsync(workspaceRoot, {
    envOpenScadPath: params.envOpenScadPath,
    pluginDataDir: optionsOrUndefined(params.pluginDataDir),
    includeOsDefaults: params.includeOsDefaults,
    logger: params.logger,
  });

  const libraries: DiscoveredLibraryInfo[] = [];
  const libFileMap: Array<{ lib: DiscoveredLibraryInfo; rootPath: string; allRelFiles: string[] }> = [];
  const seenLibKey = new Set<string>();

  for (const root of searchRoots) {
    let entries;
    try {
      entries = await readdir(root.path, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(root.path, entry.name);

      if (entry.isDirectory()) {
        const scadFiles = await wdepsCollectScadFilesUnderRoot(
          root.path,
          full,
          WDEPS_MAX_DISCOVERY_FILES_PER_LIB
        );
        if (scadFiles.length === 0) {
          continue;
        }
        const libName = entry.name;
        const dedupKey = `${root.path}:${libName}`;
        if (seenLibKey.has(dedupKey)) continue;
        seenLibKey.add(dedupKey);

        if (libraryFilter && libName.toLowerCase() !== libraryFilter && !libName.toLowerCase().includes(libraryFilter)) {
          continue;
        }

        const prioritized = wdepsPrioritizeEntryFiles(libName, scadFiles);
        const info: DiscoveredLibraryInfo = {
          name: libName,
          root: root.path,
          source: root.source,
          entryFiles: prioritized.slice(0, 12),
          scadFileCount: scadFiles.length,
        };
        libraries.push(info);
        libFileMap.push({ lib: info, rootPath: root.path, allRelFiles: prioritized });
      } else if (entry.name.toLowerCase().endsWith('.scad')) {
        const contained = await isWithinRealRootAsync(root.path, full);
        if (!contained) continue;
        const libName = entry.name.replace(/\.scad$/i, '');
        const dedupKey = `${root.path}:${entry.name}`;
        if (seenLibKey.has(dedupKey)) continue;
        seenLibKey.add(dedupKey);

        if (libraryFilter && libName.toLowerCase() !== libraryFilter && !libName.toLowerCase().includes(libraryFilter)) {
          continue;
        }

        const info: DiscoveredLibraryInfo = {
          name: libName,
          root: root.path,
          source: root.source,
          entryFiles: [contained.relPath],
          scadFileCount: 1,
        };
        libraries.push(info);
        libFileMap.push({ lib: info, rootPath: root.path, allRelFiles: [contained.relPath] });
      }
    }
  }

  const allMatchedSymbols: DiscoveredLibrarySymbol[] = [];
  let truncatedSymbols = false;

  if (shouldScanSymbols) {
    const scanCap = maxSymbols * 4;
    outer: for (const { lib, rootPath, allRelFiles } of libFileMap) {
      for (const relFile of allRelFiles) {
        const absFile = resolve(rootPath, relFile);
        const contained = await isWithinRealRootAsync(rootPath, absFile);
        if (!contained) continue;
        let fStat;
        try {
          fStat = await stat(contained.realPath);
        } catch {
          continue;
        }
        if (!fStat.isFile() || fStat.size > MAX_EXTERNAL_LIB_SINGLE_BYTES) {
          continue;
        }
        let loaded: { content: string; encoding: 'utf8' | 'base64' };
        try {
          loaded = await wdepsReadLibFileCached(contained.realPath, fStat);
        } catch {
          continue;
        }
        if (loaded.encoding !== 'utf8') continue;

        const fileSymbols = extractOpenScadTopLevelSymbols(loaded.content);
        for (const sym of fileSymbols) {
          if (queryFilter) {
            const hay = `${lib.name} ${relFile} ${sym.name} ${sym.signature}`.toLowerCase();
            if (!hay.includes(queryFilter)) {
              continue;
            }
          }
          allMatchedSymbols.push({
            library: lib.name,
            kind: sym.kind,
            name: sym.name,
            signature: sym.signature,
            file: relFile,
            line: sym.line,
          });
          if (allMatchedSymbols.length >= scanCap) {
            truncatedSymbols = true;
            break outer;
          }
        }
      }
    }
  }

  // Sort public symbols before underscore-prefixed internal helpers
  allMatchedSymbols.sort((a, b) => {
    const aPriv = a.name.startsWith('_') ? 1 : 0;
    const bPriv = b.name.startsWith('_') ? 1 : 0;
    if (aPriv !== bPriv) return aPriv - bPriv;
    return (
      a.library.localeCompare(b.library) ||
      a.name.localeCompare(b.name) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line
    );
  });

  if (allMatchedSymbols.length > maxSymbols) {
    truncatedSymbols = true;
  }
  const symbols = allMatchedSymbols.slice(0, maxSymbols);

  // If queryFilter was provided and no library matched by name, filter libraries to those with matching symbols or entry files
  const filteredLibraries =
    queryFilter && !libraryFilter
      ? libraries.filter((lib) => {
          if (lib.name.toLowerCase().includes(queryFilter)) return true;
          if (lib.entryFiles.some((f) => f.toLowerCase().includes(queryFilter))) return true;
          return symbols.some((s) => s.library === lib.name);
        })
      : libraries;

  return {
    ok: true,
    searchRoots,
    libraries: filteredLibraries,
    symbols,
    truncatedSymbols,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

function optionsOrUndefined(val?: string): string | undefined {
  return val && val.trim() ? val.trim() : undefined;
}
