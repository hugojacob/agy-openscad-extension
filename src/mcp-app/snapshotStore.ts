// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const MAX_SNAPSHOT_PNG_BYTES = 1024 * 1024; // 1 MiB hard ceiling
export const SNAPSHOT_FIFO_LIMIT = 20;

const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);
const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);

let snapshotWriteSeq = 0;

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

/**
 * Enforces FIFO retention on `.png` files in the snapshot directory, removing the oldest
 * files when count exceeds `limit` (default 20).
 */
export function pruneSnapshotDirFifo(dir: string, limit = SNAPSHOT_FIFO_LIMIT): number {
  if (!existsSync(dir) || limit < 1) {
    return 0;
  }

  const entries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.toLowerCase().endsWith('.png')) continue;
    const fullPath = join(dir, name);
    try {
      const st = statSync(fullPath);
      if (st.isFile()) {
        entries.push({ name, fullPath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore files deleted concurrently
    }
  }

  if (entries.length <= limit) {
    return 0;
  }

  // Sort oldest-first using mtimeMs with filename as deterministic monotonic tiebreaker
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  const excess = entries.length - limit;
  let pruned = 0;
  for (let i = 0; i < excess; i++) {
    try {
      unlinkSync(entries[i].fullPath);
      pruned++;
    } catch {
      // Ignore if already removed
    }
  }
  return pruned;
}

/**
 * Validates and persists a PNG snapshot into the shared non-repo FIFO-20 snapshot directory.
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
  const dir = params.snapshotDir ? resolve(params.snapshotDir) : resolveSnapshotDir();
  mkdirSync(dir, { recursive: true });

  const seq = String(++snapshotWriteSeq).padStart(4, '0');
  const stem = sanitizeSnapshotStem(params.displayName);
  const iterTag = sanitizeSnapshotIterationLabel(params.iterationLabel);
  const fileName = iterTag
    ? `snap-${Date.now()}-${seq}-${stem}-${iterTag}.png`
    : `snap-${Date.now()}-${seq}-${stem}.png`;
  const targetPath = join(dir, fileName);

  writeFileSync(targetPath, buf);
  const prunedCount = pruneSnapshotDirFifo(dir, params.fifoLimit ?? SNAPSHOT_FIFO_LIMIT);

  return {
    path: targetPath,
    width,
    height,
    bytes: buf.byteLength,
    prunedCount,
  };
}
