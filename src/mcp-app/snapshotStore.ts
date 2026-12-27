// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { writeFileAtomicSafe, writeFileAtomicSafeAsync } from './atomicFs.ts';

export const MAX_SNAPSHOT_PNG_BYTES = 1024 * 1024; // 1 MiB hard ceiling
export const SNAPSHOT_FIFO_LIMIT = 20;

const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);
const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);
const SNAPSHOT_FILE_ORDER_RE = /^snap-(\d+)-(\d+)-/;

let snapshotWriteSeq = 0;
let lastSnapshotTimestampMs = 0;
let snapshotWriteQueue: Promise<void> = Promise.resolve();

export interface SavedSnapshotResult {
  path: string;
  width: number;
  height: number;
  bytes: number;
  prunedCount: number;
}

/**
 * Resolves the shared snapshot directory strictly outside user Git repositories.
 * Prefers `${PLUGIN_DATA}/snapshots` when PLUGIN_DATA is set, otherwise falls back
 * to `join(tmpdir(), 'openscad-snapshots')`.
 */
export function resolveSnapshotDir(env: NodeJS.ProcessEnv = process.env): string {
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return join(resolve(pluginData), 'snapshots');
  }
  return join(tmpdir(), 'openscad-snapshots');
}

function ensureSafeSnapshotRoot(rawDir: string): string {
  try {
    const st = lstatSync(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write snapshot: directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to write snapshot: path is not a directory ("${rawDir}")`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      mkdirSync(rawDir, { recursive: true });
      const createdSt = lstatSync(rawDir);
      if (createdSt.isSymbolicLink()) {
        throw new Error(`Refusing to write snapshot: directory is a symlink ("${rawDir}")`);
      }
      if (!createdSt.isDirectory()) {
        throw new Error(`Refusing to write snapshot: path is not a directory ("${rawDir}")`);
      }
    } else {
      throw err;
    }
  }
  return realpathSync(rawDir);
}

async function ensureSafeSnapshotRootAsync(rawDir: string): Promise<string> {
  try {
    const st = await lstat(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write snapshot: directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to write snapshot: path is not a directory ("${rawDir}")`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      await mkdir(rawDir, { recursive: true });
      const createdSt = await lstat(rawDir);
      if (createdSt.isSymbolicLink()) {
        throw new Error(`Refusing to write snapshot: directory is a symlink ("${rawDir}")`);
      }
      if (!createdSt.isDirectory()) {
        throw new Error(`Refusing to write snapshot: path is not a directory ("${rawDir}")`);
      }
    } else {
      throw err;
    }
  }
  return realpath(rawDir);
}

/**
 * Serializes intra-process async snapshot writes and FIFO pruning in strict arrival order
 * across canonical and aliased paths without nested locks, map leaks, or rejection poisoning.
 */
function enqueueSnapshotWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = snapshotWriteQueue.then(task);
  snapshotWriteQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Decodes a base64 PNG payload (with optional data-URI prefix) and enforces the 1 MiB ceiling
 * before allocating large buffers.
 */
export function decodeSnapshotBase64(pngBase64: string): Buffer {
  if (typeof pngBase64 !== 'string') {
    throw new Error('Snapshot pngBase64 must be a string.');
  }
  const stripped = pngBase64
    .replace(/^data:image\/png;base64,/i, '')
    .replace(/\s+/g, '');

  if (stripped.length === 0) {
    throw new Error('Snapshot PNG data is empty.');
  }
  if (stripped.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped)) {
    throw new Error('Snapshot pngBase64 contains invalid base64 characters.');
  }

  const padding = stripped.endsWith('==') ? 2 : stripped.endsWith('=') ? 1 : 0;
  const decodedBytes = (stripped.length / 4) * 3 - padding;
  if (decodedBytes > MAX_SNAPSHOT_PNG_BYTES) {
    throw new Error(
      `Snapshot PNG exceeds maximum allowed size of 1 MiB (${decodedBytes} bytes).`
    );
  }

  const buf = Buffer.from(stripped, 'base64');
  if (buf.byteLength === 0) {
    throw new Error('Snapshot PNG data is empty.');
  }
  if (buf.byteLength > MAX_SNAPSHOT_PNG_BYTES) {
    throw new Error(
      `Snapshot PNG exceeds maximum allowed size of 1 MiB (${buf.byteLength} bytes).`
    );
  }
  return buf;
}

/**
 * Validates PNG 8-byte magic signature, IHDR chunk structure, dimensions, and byte-size cap.
 */
export function validatePngBuffer(buf: Buffer): { width: number; height: number } {
  if (buf.byteLength === 0) {
    throw new Error('Snapshot PNG data is empty.');
  }
  if (buf.byteLength > MAX_SNAPSHOT_PNG_BYTES) {
    throw new Error(
      `Snapshot PNG exceeds maximum allowed size of 1 MiB (${buf.byteLength} bytes).`
    );
  }
  // 8-byte signature + 4-byte length + 4-byte "IHDR" + 13-byte IHDR data + 4-byte CRC = 33 bytes
  if (buf.byteLength < 33) {
    throw new Error('Invalid PNG: payload is too short to contain a valid PNG signature and IHDR.');
  }

  for (let i = 0; i < PNG_SIGNATURE_BYTES.length; i++) {
    if (buf[i] !== PNG_SIGNATURE_BYTES[i]) {
      throw new Error('Invalid PNG: magic signature bytes do not match PNG specification.');
    }
  }

  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.toString('ascii', 12, 16);
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') {
    throw new Error(`Invalid PNG: expected 13-byte IHDR chunk, found "${ihdrType}" (${ihdrLen} bytes).`);
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compressionMethod = buf[26];
  const filterMethod = buf[27];
  const interlaceMethod = buf[28];

  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error(`Invalid PNG: unsupported IHDR dimensions (${width}x${height}).`);
  }
  if (!VALID_PNG_BIT_DEPTHS.has(bitDepth) || !VALID_PNG_COLOR_TYPES.has(colorType)) {
    throw new Error(
      `Invalid PNG: unsupported IHDR bit depth (${bitDepth}) or color type (${colorType}).`
    );
  }
  if (compressionMethod !== 0 || filterMethod !== 0 || (interlaceMethod !== 0 && interlaceMethod !== 1)) {
    throw new Error('Invalid PNG: unsupported IHDR compression, filter, or interlace method.');
  }

  return { width, height };
}

function sanitizeSnapshotStem(displayName?: string): string {
  const raw = displayName ? basename(displayName) : 'model';
  const cleaned = raw
    .replace(/\.scad$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 40);
  return cleaned || 'model';
}

/**
 * Sanitizes an optional iteration or diff range label (e.g. "v2", "HEAD", "v3→v8")
 * into a safe filename tag without path separators or dots.
 */
export function sanitizeSnapshotIterationLabel(iterationLabel?: string): string {
  if (typeof iterationLabel !== 'string') {
    return '';
  }
  return iterationLabel
    .trim()
    .replace(/\u2192|->/g, '-to-')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 24)
    .replace(/[_-]+$/g, '');
}

function compareUnsignedDigitStrings(a: string, b: string): number {
  const na = a.replace(/^0+/, '') || '0';
  const nb = b.replace(/^0+/, '') || '0';
  if (na.length !== nb.length) {
    return na.length - nb.length;
  }
  return na < nb ? -1 : na > nb ? 1 : 0;
}

/**
 * Strict total order over snapshot entries:
 * 1. `mtimeMs` ascending (preserves cross-process and external `.png` ordering)
 * 2. Partition non-matching `.png` files before `snap-<ts>-<seq>-*` files so transitivity holds
 * 3. Arbitrary-precision numeric `(ts, seq)` ascending for `snap-<ts>-<seq>-*` files
 * 4. Deterministic ASCII filename tiebreaker
 */
function compareSnapshotFifoEntries(
  a: { name: string; mtimeMs: number },
  b: { name: string; mtimeMs: number }
): number {
  if (a.mtimeMs !== b.mtimeMs) {
    return a.mtimeMs - b.mtimeMs;
  }
  const ma = SNAPSHOT_FILE_ORDER_RE.exec(a.name);
  const mb = SNAPSHOT_FILE_ORDER_RE.exec(b.name);
  if (ma && !mb) return 1;
  if (!ma && mb) return -1;
  if (ma && mb) {
    const tsDiff = compareUnsignedDigitStrings(ma[1], mb[1]);
    if (tsDiff !== 0) return tsDiff;
    const seqDiff = compareUnsignedDigitStrings(ma[2], mb[2]);
    if (seqDiff !== 0) return seqDiff;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Enforces FIFO retention on regular `.png` files in the snapshot directory using lstat
 * (never following symlinks), removing the oldest files when count exceeds `limit` (default 20).
 */
export function pruneSnapshotDirFifo(dir: string, limit = SNAPSHOT_FIFO_LIMIT): number {
  const maxFiles = Math.floor(limit);
  if (!Number.isFinite(limit) || maxFiles < 1) {
    return 0;
  }

  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  const entries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.png')) continue;
    const fullPath = join(dir, name);
    try {
      const st = lstatSync(fullPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        entries.push({ name, fullPath, mtimeMs: st.mtimeMs });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  if (entries.length <= maxFiles) {
    return 0;
  }

  // Sort oldest-first using mtimeMs with deterministic (ts, seq) / ASCII tiebreaker
  entries.sort(compareSnapshotFifoEntries);

  const excess = entries.length - maxFiles;
  let pruned = 0;
  for (let i = 0; i < excess; i++) {
    try {
      unlinkSync(entries[i].fullPath);
      pruned++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return pruned;
}

/**
 * Non-blocking async equivalent of pruneSnapshotDirFifo using fs/promises lstat/readdir/unlink.
 */
export async function pruneSnapshotDirFifoAsync(
  dir: string,
  limit = SNAPSHOT_FIFO_LIMIT
): Promise<number> {
  const maxFiles = Math.floor(limit);
  if (!Number.isFinite(limit) || maxFiles < 1) {
    return 0;
  }

  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  const entries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.png')) continue;
    const fullPath = join(dir, name);
    try {
      const st = await lstat(fullPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        entries.push({ name, fullPath, mtimeMs: st.mtimeMs });
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  if (entries.length <= maxFiles) {
    return 0;
  }

  entries.sort(compareSnapshotFifoEntries);

  const excess = entries.length - maxFiles;
  let pruned = 0;
  for (let i = 0; i < excess; i++) {
    try {
      await unlink(entries[i].fullPath);
      pruned++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return pruned;
}

/**
 * Keeps generated snapshot filename timestamps monotonically non-decreasing within the process
 * so `(ts, seq)` breaks same-tick filesystem `mtimeMs` ties deterministically.
 */
function allocateSnapshotTimestampMs(): number {
  const now = Date.now();
  lastSnapshotTimestampMs = now >= lastSnapshotTimestampMs ? now : lastSnapshotTimestampMs;
  return lastSnapshotTimestampMs;
}

function buildSnapshotFileName(displayName?: string, iterationLabel?: string): string {
  const ts = allocateSnapshotTimestampMs();
  const seq = String(++snapshotWriteSeq).padStart(4, '0');
  const stem = sanitizeSnapshotStem(displayName);
  const iterTag = sanitizeSnapshotIterationLabel(iterationLabel);
  return iterTag
    ? `snap-${ts}-${seq}-${stem}-${iterTag}.png`
    : `snap-${ts}-${seq}-${stem}.png`;
}

/**
 * Validates and atomically persists a PNG snapshot into the shared non-repo FIFO-20 snapshot directory.
 */
export function saveSnapshotPng(params: {
  pngBase64: string;
  displayName?: string;
  iterationLabel?: string;
  snapshotDir?: string;
  fifoLimit?: number;
}): SavedSnapshotResult {
  const buf = decodeSnapshotBase64(params.pngBase64);
  const { width, height } = validatePngBuffer(buf);
  const rawDir = params.snapshotDir ? resolve(params.snapshotDir) : resolveSnapshotDir();
  const realDir = ensureSafeSnapshotRoot(rawDir);
  const targetPath = join(realDir, buildSnapshotFileName(params.displayName, params.iterationLabel));

  writeFileAtomicSafe(targetPath, buf, {
    matchedRealRoot: realDir,
    label: 'snapshot PNG',
    tempPrefix: 'openscad-snap',
  });
  const prunedCount = pruneSnapshotDirFifo(realDir, params.fifoLimit ?? SNAPSHOT_FIFO_LIMIT);

  return {
    path: targetPath,
    width,
    height,
    bytes: buf.byteLength,
    prunedCount,
  };
}

/**
 * Non-blocking async variant of saveSnapshotPng using atomic symlink-safe writes.
 * Serializes intra-process async writes and FIFO pruning in arrival order (including across
 * symlinked ancestor aliases) so concurrent bursts avoid libuv completion races and preserve
 * arrival-order FIFO-20 eviction under non-regressing OS filesystem clocks.
 * Note: leaf snapshotDir symlinks are rejected, while OS-level ancestor symlinks (e.g. /var -> /private/var)
 * are canonicalized via realpath consistently with atomicFs.ts.
 */
export async function saveSnapshotPngAsync(params: {
  pngBase64: string;
  displayName?: string;
  iterationLabel?: string;
  snapshotDir?: string;
  fifoLimit?: number;
}): Promise<SavedSnapshotResult> {
  const buf = decodeSnapshotBase64(params.pngBase64);
  const { width, height } = validatePngBuffer(buf);
  const rawDir = params.snapshotDir ? resolve(params.snapshotDir) : resolveSnapshotDir();
  const fifoLimit = params.fifoLimit ?? SNAPSHOT_FIFO_LIMIT;

  return enqueueSnapshotWrite(async () => {
    const realDir = await ensureSafeSnapshotRootAsync(rawDir);
    const targetPath = join(
      realDir,
      buildSnapshotFileName(params.displayName, params.iterationLabel)
    );

    await writeFileAtomicSafeAsync(targetPath, buf, {
      matchedRealRoot: realDir,
      label: 'snapshot PNG',
      tempPrefix: 'openscad-snap',
    });
    const prunedCount = await pruneSnapshotDirFifoAsync(realDir, fifoLimit);

    return {
      path: targetPath,
      width,
      height,
      bytes: buf.byteLength,
      prunedCount,
    };
  });
}
